# Lumo delivery architecture audit (Phase 1)

Date: 2026-12-13. Branch: `freebuff/015a5b790c2d6b2550c48f66`.

## What existed before this work

| Area | State found | Reused? |
| --- | --- | --- |
| Agent builder / runtime | Real. `server/services/agents.ts`, `chat.ts` (`runAgentTurn`, `agentStream`), providers, memory, tool registry. | Yes, unchanged |
| Conversations | Real. `conversations` + `messages`, channel check constraint for web/link/widget/api/telegram/workflow/embed. | Yes, extended with `whatsapp` |
| Old deployments | Real but thin: one `deployments` row per agent+channel (link, widget, telegram, api, webhook), public `/api/public/agents/:key/chat`, `/widget.js` loader, Telegram bot token storage and webhook. | Yes, kept working |
| Public chat UI | **Stub.** `src/pages/public-chat.tsx` rendered "Public Chat / Embedded Chat" text only, so every shareable link and widget iframe was unusable. | Replaced with a real chat page |
| Clients / customer records | **Missing.** No concept of a delivered client. | New |
| Central identity mapping | **Missing.** Telegram conversations used chat id, widget used IP. No verified identity model. | New |
| Deployment versions / rollback | **Missing.** Agent edits changed live behaviour with no snapshot. | New |
| Access security for links | **Missing.** Any `public_key` opened the agent; no password, code, invitation, expiry or session revocation. | New |
| WhatsApp | **Missing.** Only a generic integration connector, no webhook, no send. | New adapter |
| Telegram delivery | Real bot connection and webhook registration; identity was the chat id with no verified mapping. | Extended with a delivery channel, kept old path |
| Website widget | Real loader script, no domain allowlist, no server-side origin check. | Extended |
| Onboarding | **Missing.** | New |
| Approvals | Real tool approval engine (`tool_executions`, `resumeAfterApproval`), only reachable in the dashboard. | Reused, bound to channel identities |
| Usage metering | Real `usage_records`; no channel message kind. | Extended |
| Tenant isolation | Real RLS (`app_current_org()`), `withTenant`. | Reused for every new table |
| Auth | Custom session + CSRF (not Better Auth). | Unchanged; no second auth system |

## Duplicated or nonfunctional features found

- `server/routes/public.ts` agent chat lets an anonymous visitor run any agent tool. That is the old link path; the new delivery gateway restricts unverified senders to zero tools.
- `getPublicDeployment` checks only `deployments.status`, not client suspension.
- `deployments` table conflates "channel configuration" and "deployment".
- The widget loader trusts `data-agent-key`; there is no origin check.

## What this implementation added

- `clients`, `client_identities`, `channel_identities` (central mapping).
- `agent_deployments`, `agent_deployment_versions` (publish + rollback).
- `agent_access_channels` (link/widget/whatsapp/telegram with access mode, hashed password, encrypted secrets, domain allowlist).
- `client_access_sessions`, `client_access_otps`, `channel_messages`, `channel_webhook_events`, `client_onboarding_sessions`, `delivery_approvals`.
- One gateway, `handleInboundDeliveryMessage`, that every channel calls before the existing `runAgentTurn`.
- One management API (`/api/delivery`) and one public API (`/api/public/delivery`).
- One dashboard page (`/app/delivery`), one client chat page (`/a/:key`), one onboarding page (`/onboard/:token`), and a real public/widget chat page.

## Not replaced

No second agent engine, no second auth, no Supabase/Convex. The old `/api/deployments` and `/api/public/agents/:key` endpoints still work for existing links.
