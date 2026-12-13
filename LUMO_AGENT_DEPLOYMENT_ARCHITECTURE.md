# Lumo agent deployment architecture

## Shape

```
Private link ─┐
WhatsApp ─────┤
Telegram ─────┼─► Channel gateway ─► identity resolution ─► deployment + agent
Website widget┘        │                                      │
                       │                                      ▼
                       └────────────► existing Lumo runtime (chat.ts)
                                      model + memory + tools + integrations
                                              │
                                              ▼
                                      same channel replies
```

One agent, one runtime, one tool registry. Channels are transports.

## Data model (migration `028_agent_delivery.sql`)

- `clients` — the customer (individual, business, organization, team).
- `client_identities` — people inside a client.
- `channel_identities` — channel ids (`whatsapp`, `telegram`, `widget`, `link`) mapped to one identity, `UNIQUE(channel, external_id)` platform wide.
- `agent_deployments` — agent delivered to a client, status `draft|active|paused|suspended|archived`, settings JSON.
- `agent_deployment_versions` — snapshot of agent instructions/model/memory/permissions/tools. Publish, supersede, rollback.
- `agent_access_channels` — link, widget, telegram, whatsapp. Access mode, scrypt password hash, encrypted secrets, allowed domains, status.
- `client_access_sessions` — hashed bearer token, expiry, revocation, optional identity, bound conversation.
- `client_access_otps` — hashed email codes, expiry, attempts.
- `channel_messages` — inbound/outbound log with provider message id (unique for inbound, so retries are idempotent).
- `channel_webhook_events` — replay protection per channel.
- `client_onboarding_sessions` — invitation token hash, verification state, expiry.
- `delivery_approvals` — one row per sensitive action, bound to deployment, conversation, identity, execution id, expiry.

Every table has `org_id`, RLS policy and grants for `nexus_app` (same pattern as `007_rls.sql`).

## Deployment lifecycle

1. Create deployment → snapshot is stored as version 1 `draft`.
2. `POST /api/delivery/deployments/:id/publish` → snapshots the current agent, promotes the draft on first publish (otherwise creates version n), sets deployment `active`.
3. Pause / resume / suspend / archive through `POST /api/delivery/deployments/:id/status`.
4. Rollback restores agent instructions, model, memory and permissions from a chosen version. Conversations, connected accounts and browser sessions are untouched.

## Gateway contract

`handleInboundDeliveryMessage({ channel, externalId, text, providerMessageId, identityId?, conversationId? })`

1. Channel usable? (channel active, deployment active, client active)
2. Idempotency check on provider message id.
3. Sender identity: `channel_identities.verified = true` or the session identity.
4. Conversation: shared per identity when `settings.shareConversationsAcrossChannels`, else per channel + sender.
5. `runAgentTurn` with `allowedToolKeys: []` for unverified senders.
6. Persist inbound/outbound message and meter one `channel_message` usage record.
7. Approval events become `delivery_approvals` and the reply carries `APPROVE <code>` / `REJECT <code>`.

## Verified

- Link and widget traffic reaches the same agent row and the same tool registry.
- An anonymous widget visitor cannot execute an approval-gated tool.
- Approvals from a verified client execute the bound tool exactly once.
