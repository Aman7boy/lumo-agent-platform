# Lumo — System Architecture

Lumo is a multi-tenant AI Agent Builder. This document describes the design
that the code in this repository already implements, and where the requested
target stack (Next.js 15, Prisma, Clerk, Redis/BullMQ, Pinecone, LangGraph)
fits as adapters. The running application is React/Vite + Express +
PostgreSQL (Neon in production, PGlite locally) with SQL migrations; the
Prisma schema in `prisma/schema.prisma` is the portable model of the same
tables. Nothing below requires a rewrite: each target component maps to a
seam that already exists.

## 1. System architecture

```
                        Browser (React SPA)
                              │
                    HTTPS + session cookie + CSRF
                              ▼
   ┌──────────────────────────────────────────────────────────────┐
   │  API process (Express, server/)                              │
   │                                                              │
   │  attachAuth ──► TenantMiddleware (tenantContextOf)           │
   │     session → membership → { workspaceId, role, type,        │
   │                               integrationIdentity }          │
   │                              │                               │
   │  requirePermission guards (RBAC)                             │
   │                              │                               │
   │  Routes ──► Services ──► withTenant() ──► PostgreSQL (Neon)  │
   │                  │                    FORCE RLS,            │
   │                  │                    SET LOCAL app.org_id    │
   │                  ▼                                           │
   │        Integration Gateway                                   │
   │        server/services/integration-gateway.ts                │
   │                  │                                           │
   │     ┌────────────┼─────────────┬──────────────┐              │
   │     ▼            ▼             ▼              ▼              │
   │ Composio     Native      Custom API        MCP (future)      │
   │ Provider     Provider     Provider                          │
   │     │                                                        │
   └─────┼────────────────────────────────────────────────────────┘
         ▼
   Composio platform API ──► Google / Microsoft / Slack / Notion /
                             HubSpot / Salesforce / Jira / …

   Background jobs (server/services/jobs.ts, DB-polled, SKIP LOCKED)
   ── BullMQ + Redis replaces this seam without API changes.
```

Agents never call Composio. The tool engine calls
`executeIntegrationOperation`, which delegates to `executeViaGateway`.
The gateway resolves the workspace, checks the agent-level tool permission,
and dispatches to a provider adapter chosen by the connection's `provider`
column. Composio user ids, connected-account ids, access tokens and provider
URLs never reach a prompt, a tool schema, or the browser.

## 2. Tenancy and isolation

- A **workspace** is an `organizations` row. Every tenant row carries
  `org_id` (the `workspaceId` of the Prisma model). `organizations.id`
  remains the primary key; existing ids are never changed.
- **Workspace identity.** On creation the server generates
  `integration_identity = 'workspace_<uuid without dashes>'`
  (migration `031_workspace_identity.sql`, regenerated and backfilled for
  every existing workspace). It is unique, stored server-side, and never
  returned in a workspace response. `auth.orgType`, `auth.orgParentId` and
  `auth.integrationIdentity` carry them on the request;
  `tenantContextOf(req)` in `server/middleware/auth.ts` is the
  TenantMiddleware record every service receives.
- **Two isolation layers.** (1) Every query runs inside `withTenant()`,
  which sets `SET LOCAL ROLE nexus_app` and `app.org_id` and is governed by
  FORCE row-level security (`007_rls.sql`, `031` for `tool_permissions`).
  (2) Services still filter by `org_id` explicitly. A cross-workspace id
  simply returns no row — there is no cross-tenant read path.
  Note: the owner-connection `dbQuery/dbOne` helpers bypass RLS by design;
  they are used only for session/membership resolution and platform tables,
  always with an explicit tenant predicate or user predicate.
- **Soft delete.** `deleted_at` on workspaces, agents and connections;
  queries filter it out.

## 3. Workspace types and agency mode

| Type | Meaning | Created by |
|---|---|---|
| `individual` | Personal workspace | the user |
| `business` | Company workspace | owner/admin |
| `agency` | Agency that provisions client workspaces | owner |

A client workspace has `parent_workspace_id` → an agency workspace
(constraint: the parent must be `agency`, never self). The parent link
grants **no data access**: membership is the only way in, so an agency
operator cannot read a client's agents, conversations, or credentials, and
cannot authorize the client's Google/Microsoft/Slack/HubSpot/Salesforce
accounts. Only a client workspace OWNER/ADMIN can start those consent
screens (`integration.connect`), and the consent is completed by that
client's own admin. An agency can create and configure client agents by
holding a member role in the client workspace, which is a separate,
visible membership — never a side channel.

## 4. RBAC

Roles: `OWNER`, `ADMIN`, `AGENT_MANAGER`, `MEMBER`, `VIEWER` (stored as
`owner|admin|agent_manager|member|viewer`). The matrix is a flat permission
list in `server/lib/rbac.ts`; OWNER has every permission.

| Permission | OWNER | ADMIN | AGENT_MANAGER | MEMBER | VIEWER |
|---|---|---|---|---|---|
| Create/delete workspace, manage billing | ✓ | billing ✓ | | | |
| Create/manage agents | ✓ | ✓ | ✓ | run only | read |
| **Connect/disconnect an OAuth account** | ✓ | ✓ | | | |
| Manage actions, assign agents, tool permissions | ✓ | ✓ | ✓ | | |
| Read integrations/agents | ✓ | ✓ | ✓ | ✓ | ✓ |

`integration.connect` / `integration.disconnect` are granted to OWNER and
ADMIN only — deliberately narrower than `integration.write`. An agent
manager can configure tools for an already-connected account but cannot
authorize a new outside account. Route guards use `requirePermission(...)`
in `server/middleware/auth.ts`.

## 5. Integration Gateway and providers

```ts
interface IntegrationProvider {
  key: 'composio' | 'native' | 'mcp' | 'custom_api';
  connect(ctx):    Promise<{ redirectUrl, state, ... }>;
  disconnect(ctx): Promise<{ ok: true }>;
  status(ctx):     Promise<{ connected, status, accountLabel, error }>;
  refresh(ctx):    Promise<ProviderStatus>;
  execute(req):    Promise<{ ok, data, error, durationMs }>;
}
```

- `ComposioProvider` (in `integration-gateway.ts`) delegates to
  `beginComposioConnect` / `completeComposioConnection` /
  `executeComposioAction` / `syncComposioConnection` in
  `integration-center.ts` and `lib/composio.ts`. It is the only place that
  knows the platform key, the connected-account id and the slug mapping.
- `NativeProvider` delegates to the native connectors in `integrations.ts`
  (`executeNativeOperation`) and `executeCustomApiAction`. Future
  `NativeGoogleProvider`, `NativeMicrosoftProvider`, `ZapierProvider` and
  `MCPProvider` implement the same interface; agents see no change.
- **Workspace-scoped identity.** For `org_workspace` connections the
  Composio user id is the workspace integration identity; `personal` and
  `org_member` scopes keep member-scoped ids (`integration-center.ts:
  composioUserId`). The callback verifies the returned account belongs to
  the expected identity before marking the connection connected. The
  platform owner's personal accounts are never used: a connection row
  exists only inside a tenant workspace, created by a tenant user starting
  the flow, and stores `authorized_by` = that user.
- **Tool permissions.** The workspace owns the connection; agents only
  hold a permission. Execution requires (a) the `agent_tools` assignment
  for the tool and (b) an enabled `agent_integration_permissions` row
  (agent × workspace integration, migration `032`), and (c) no explicit
  deny in the legacy per-connection `tool_permissions` (agent ×
  connection, migration `031`) — an explicit deny always wins. Routes:
  `GET/PUT /api/integrations/agents/:agentId/integration-permissions`
  guarded by `agent.integration_permissions` (legacy
  `tool-permissions` routes stay and sync the new table).
- **Dynamic connection resolution.** Tools name only the workspace
  integration (`integrationId`) and the action. `tools.config` never
  carries `credentialId`: the gateway resolves the workspace connection
  at call time (`resolveWorkspaceConnection(workspaceId, integrationId)`
  — most recently verified connected row). `executeTool(workspaceId,
  agentId, integrationId, action, payload)` is the agent-visible shape;
  `credentialId` remains an internal gateway parameter only. Reconnecting
  or rotating a connection never touches agent configuration, and one
  connection serves any number of permitted agents.

## 6. OAuth authorization flow

```
Client Workspace Admin          Lumo backend                Composio        Google
        │                POST /composio/:toolkit/start        │                │
        │ ───────────────────────►│  require integration.connect               │
        │                         │  beginComposioConnect:                     │
        │                         │   composioUserId = workspace_<uuid>        │
        │                         │ ────────────────────────►│ create link    │
        │                         │ ◄────────────────────────│ redirectUrl    │
        │ ◄───────────────────────│ { redirectUrl }          │                │
        │ ─ browser ─────────────────────────────────────────────────────────►│ consent
        │ ◄───────────────────────────────────────────────────────────────────│ admin approves
        │                         │  GET /composio/callback?connected_account_id│
        │                         │ ◄────────────────────────│                │
        │                         │  completeComposioConnection: verify        │
        │                         │  account.userId == workspace identity,   │
        │                         │  status == ACTIVE ──► status=connected,  │
        │                         │  authorized_by = admin, audit log        │
        │ ◄───────────────────────│ redirect /app/integrations?connected=…     │
```

Native OAuth (where configured) uses the same shape with PKCE and a hashed,
10-minute `integration_oauth_states` row. The browser session is never the
proof — the state/identity record is.

## 7. Agent execution sequence

```
User ──► Chat UI ──► POST /conversations/:id/messages
                         │
                         ▼
                    Tool engine (server/services/tool-engine.ts)
                         │  schema validation
                         │  approval gate (requires_approval tools)
                         ▼
                    executeIntegrationOperation(orgId, toolConfig, args, agentId)
                         │
                         ▼
                    Integration Gateway.executeViaGateway
                         │  resolveWorkspaceConnection(workspaceId, integrationId)
                         │  loadCredential(workspaceId, connectionId)  [RLS]
                         │  provider = connection.provider
                         │  Permission Service: agent in workspace +
                         │  agent_integration_permissions enabled + no legacy deny
                         ▼
                    Provider.execute
                         │  Composio: executeComposioAction
                         │    · workspace connection connected?
                         │    · executeComposioTool(userId = workspace identity,
                         │         connectedAccountId, slug)
                         ▼
                    Result ──► tool_executions row + audit `integration.executed`
                         ──► back into the model's context
```

Every execution is recorded in `tool_executions` and audited. The model
sees only the tool name, its JSON schema, and the returned data.

## 8. Data model (ERD summary)

Full schema: `prisma/schema.prisma`. SQL migrations are authoritative.

```
User 1───* WorkspaceMember *───1 Workspace (organizations)
Workspace 1───* Agent 1───* AgentVersion / AgentMemory / AgentSession
Workspace 1───* Integration 1───* IntegrationConnection (integration_credentials)
Agent *───* Integration  via AgentIntegrationPermission (agent × integration, enabled)
Agent *───* IntegrationConnection  via ToolPermission (legacy agent × credential, allowed)
Workspace 1───* AuditLog          Workspace 1───* OAuthState
Workspace 1───* AgentExecution (tool_executions)
Agency Workspace 1───* Client Workspace (parent_workspace_id) — link only, no data access
```

Every table has UUID ids, `created_at`, `updated_at`, foreign keys with the
right cascade, and indexes on `(org_id, …)`. Soft delete via `deleted_at`.

## 9. Folder structure

```
server/
  index.ts                 boot, worker, production key gate
  config.ts                env, secrets (MASTER_KEY / SESSION_SECRET)
  middleware/auth.ts       attachAuth, tenantContextOf, guards
  lib/  rbac.ts · workspace-identity.ts · audit.ts · crypto.ts · composio.ts
  db/   index.ts (withTenant/RLS) · migrate.ts · migrations/001…031
  services/
    organizations.ts       workspaces, members, invitations
    integration-gateway.ts IntegrationProvider, ComposioProvider, permissions
    integration-center.ts  Composio connect/complete/execute, native OAuth
    integrations.ts        native connectors, executeNativeOperation
    tool-engine.ts         agent tool loop, approvals, execution records
    security.ts · jobs.ts · oauth-connectors.ts · ocr/ …
  routes/  orgs.ts · integrations.ts · agents… · admin.ts
src/  pages/ (workspace dashboard, integrations, agents, …) · components/
prisma/schema.prisma       portable model of the same tables
```

API surface (all tenant routes behind `requireAuth + requireOrg`):

- `GET/POST /api/orgs`, `GET/PATCH /api/orgs/current`, members + invitations
- `GET /api/integrations`, `POST /api/integrations/composio/:toolkit/start`
  (`integration.connect`), `POST /api/integrations/:id/oauth/start`,
  `POST /api/integrations/:id/credentials` (connect),
  `DELETE /api/integrations/connections/:id` (disconnect),
  `POST /api/integrations/connections/:id/test`,
  `GET/PUT …/connections/:id/agents`, `…/actions`, `…/custom-actions`
- `GET/PUT /api/integrations/agents/:agentId/tool-permissions`
- Callbacks (unauthenticated, proof by state/identity):
  `GET /api/integrations/composio/callback`, `…/oauth/callback`,
  `POST /api/integrations/composio/webhook`

UI: workspace dashboard (`/app`), Agents, Integrations (Google, Microsoft,
Slack, Notion, HubSpot, Salesforce, Jira — Connected / Disconnected /
Pending / Error with Connect, Reconnect, Disconnect), Knowledge Base,
Members, Settings, Billing. The Integrations page never shows a Composio
brand, key, entity id or workspace identity.

## 10. Security design

- **Encryption at rest.** Connections' credentials and provider keys are
  AES-256-GCM (`v1.<iv>.<tag>.<ciphertext>`) under `MASTER_KEY` (exactly 32
  bytes, base64). `SESSION_SECRET` signs sessions/CSRF/MFA. In production
  both are required; the server refuses to boot without them. Secrets are
  never sent to the browser.
- **OAuth states** are stored hashed, single-use, 10-minute expiry.
- **CSRF** on every session mutation; API keys are scoped and hashed.
- **SSRF guard** on user-supplied URLs; private networks blocked unless
  explicitly enabled for self-hosted providers.
- **Approvals.** Tools marked `requires_approval` pause for a human
  decision before execution.
- **Audit.** `audit_logs` records login, authorization, permission changes,
  agent execution and integration usage
  (`integration.composio_link_started`, `integration.composio_connected`,
  `integration.executed`, `tool_permission.granted/denied`,
  `agent_integration_permission.granted/denied`, …).
- **Platform Owner boundary.** The platform Composio key lives encrypted in
  `platform_composio_settings`, set only in the Platform Owner console.
  The owner never completes a tenant consent screen: every connection is
  started by a tenant OWNER/ADMIN, under that workspace's identity, and
  stores `authorized_by`.

## 11. Scalability and deployment

- **Neon PostgreSQL.** Pooled `DATABASE_URL` (`pg` pool, `max: 10` per
  process; raise per replica, PgBouncer handles the rest), `DIRECT_URL` for
  migrations. Indexes are workspace-leading: `(org_id, created_at DESC)`,
  `(workspaceId, agentId)`, `(credentialId)`, partial indexes for active
  rows. Supports 100k+ workspaces / 1M+ agents / 10M+ executions: tenant
  rows are narrow, RLS policies are single-index predicates, and execution
  history is append-only.
- **Jobs.** Today: in-process DB-polled worker (`jobs.ts`, 1.5 s poll,
  `FOR UPDATE SKIP LOCKED`, ≤3 retries) — stateless, so N API replicas are
  safe. The BullMQ/Redis split is a seam: move job producers to BullMQ
  queues and run the same handlers in worker processes; no route or schema
  change. `docker-compose.yml` provides the Redis profile.
- **Cache/vector.** pgvector in the same Neon database serves memory and
  knowledge embeddings today (single 1536-dim column normalised across
  providers). Redis caching and a Pinecone adapter sit behind the same
  `embeddings`/memory service seam; LangGraph sits behind the tool engine
  when richer agent graphs are needed. None are required for correctness.
- **Docker.** `Dockerfile` (node:22-alpine) builds to `/app/dist` and runs
  API + static web on port 4000 with `DATA_DIR=/data`.
  `docker compose up` needs `APP_URL`, `DATABASE_URL`, `MASTER_KEY`,
  `SESSION_SECRET` (see `.env.example`).
- **CI/CD.** `.github/workflows/ci.yml`: `npm ci → typecheck → test →
  build` on every push/PR. Deploy = build image, set the four env vars,
  run migrations automatically at boot (`migrate.ts` runs sorted
  `server/db/migrations/*.sql` and records `schema_migrations`).

## 12. Mapping to the requested stack

| Request | Implementation |
|---|---|
| Next.js 15 / Clerk | Existing React SPA + session auth; components are plain React + TypeScript. A Next.js shell can host the same pages later without API changes. |
| Prisma | `prisma/schema.prisma`; SQL migrations remain authoritative (RLS, pgvector). |
| Redis / BullMQ | `jobs.ts` seam; compose Redis profile provided. |
| Pinecone / LangGraph | pgvector + tool-engine seams (see §11). |
| MCP | `mcp` provider key reserved in the gateway. |
| Neon | `DATABASE_URL` pooled + `DIRECT_URL`; production database. |
