# Composio Agent Integration Report

How Composio connects to Lumo's Agent Builder and Agent Runtime. Nothing
here is a separate dashboard: the Integration Center, the builder section and
the runtime all use the same services (`integration-center.ts`,
`tool-engine.ts`, `chat.ts`).

## 1. Builder: "Tools & Integrations"

In **Agent Builder → Tools & knowledge**, the first card is now
**Tools & Integrations**:

1. Pick one connected account (the dropdown lists only accounts this
   workspace owns, with application name, account label and status).
2. The real actions for that toolkit load from Composio
   (`GET /integrations/connections/:id/actions`). Each row shows the action
   name, its real description, and a risk badge:
   - **Read** — runs automatically.
   - **Write — approval** — pauses for human approval by default.
   - **Approval** — unknown risk, approval required by default.
3. Tick only the actions this agent may use and click
   **Save Tools & Integrations**. This writes real `tools` rows bound to that
   one credential (`setComposioActions`) and re-verifies the connection.
4. The new tools appear in the **Tools** card below. Attach them to the
   agent with the checkboxes, and optionally override approval per tool
   ("Tool default", "Always require approval", "Run without approval").
5. Save the agent. Different agents can attach different subsets of actions;
   nothing is shared automatically.

If the workspace has no connected account, the card says so and links to the
Integration Center instead of showing fake options.

## 2. Runtime execution

When a user chats with an agent, the existing chat pipeline runs:

1. The agent's attached tools are loaded (`agent_tools`).
2. The model (any configured provider — OpenAI-compatible providers go
   through the same tool-calling path) emits a tool call; arguments are
   validated against the tool's real schema.
3. The tool engine re-validates tenant, user, agent assignment, permission
   scope and the bound credential before anything executes. Frontend-supplied
   account ids are never trusted.
4. For Composio tools, the stored connected-account id for that credential is
   used server-side. The platform API key and any OAuth token never reach
   the browser or the model.
5. Multi-step calling continues until the model answers without a tool call;
   each step is logged in `tool_executions` and audited.
6. The grounded result returns through the same channel the user wrote on
   (web chat, public link, API, or messaging deployments).

Example: "Find my latest unread email" → the Gmail fetch tool bound to the
customer's own credential executes → the real emails go back to the model →
the answer is generated from them.

## 3. Permissions and approvals

- Per-action risk comes from Composio action metadata (read vs write verbs),
  stored on the tool at assignment time.
- Defaults: read = auto, write/unknown = approval. The builder can override
  per agent+tool.
- An approval request is bound to tenant, user, agent, tool, exact arguments
  and a 24-hour expiration (`tool_executions.approval_expires_at`). Expired
  approvals auto-reject and disappear from the pending list. Approving one
  call never approves another.

## 4. Connection management

The Integration Center "Connections" tab shows application, account identity,
owner, status, assigned agents, permissions, last verified/used times and
errors, with connect, verify (test), reconnect, revoke/disconnect, agent
assignment and execution history. Revoking deletes the Composio connected
account and blocks all future execution for that credential.

## 5. Catalog honesty

The marketplace lists only toolkits Composio actually returns, with real
names, descriptions, logos and auth schemes. **Refresh catalog** re-fetches
them live. Actions listed per connection come from
`GET /tools?toolkit_slug=…`; unknown slugs are rejected at save time.

## 6. Known limits

- Live execution against a real customer account is implemented end to end
  but was not exercised in the sandbox (no authorized Google account was
  available). See `COMPOSIO_TEST_REPORT.md`.
- Provider support in the runtime is unchanged: whichever model provider the
  agent uses, tool calls flow through the same engine.
