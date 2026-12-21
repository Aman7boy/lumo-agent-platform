# LUMO Telegram Skills Registry Report

Date: 2026-12-21

## 1. Purpose

The Telegram skills system exposes only skills that have a real execution path. Each skill maps to one of two sources:

1. **Built-in Telegram action** — a handler in `server/services/telegram-center.ts` (`runAction`).
2. **Agent tool** — a row in the workspace `tools` table that is enabled for the selected agent through `agent_tools`.

There are no placeholder skills and no decorative buttons. If a handler does not exist, validation rejects the menu item and the skills API cannot configure it.

## 2. Skill record fields

From `shared/telegram-skills.ts` and `server/services/telegram-skills.ts`:

- Skill ID (`skillKey`): action id (`chat`, `documents`, `reports`, …) or tool key (`current_time`, `gmail_search`, …).
- Name and description.
- Category: communication, calendar, google_workspace, browser, documents, business_intelligence, task_management, notifications, automation, knowledge, other.
- Source: `telegram_action` or `agent_tool`.
- Required permissions (workspace permissions such as `agent.run`, `document.read`, `tool.approve`) or `public` for setting/help/notifications.
- Required integrations: for agent tools, the tool's `integration_id` when present.
- Input schema: the tool's real JSON schema; built-in actions use their guided input steps.
- Output schema: tool engine result, or the action's response.
- Approval requirement: from the tool's `requires_approval` flag.
- Execution handler: `telegram-center.runAction` for built-in actions, `tool_engine.executeTool` for agent tools.
- Availability status and note: enabled/disabled, available/unavailable with a reason (for example the agent is missing the tool or the workspace feature is unavailable).
- Role visibility (`roleVisibility[]`): optional allowed workspace roles. Empty means all roles that pass the action permission check.
- Label override.

Stored overrides live in `telegram_skill_settings` per `(bot_id, agent_id, skill_key)` with RLS by `org_id`.

## 3. Built-in Telegram actions

Defined in `shared/telegram.ts` (`TELEGRAM_ACTIONS`):

| Action | Permission | What actually runs |
| --- | --- | --- |
| `chat` | `agent.run` | Existing Lumo agent runtime through `executeAgent` |
| `voice` | `agent.run` | Real download + configured STT provider + agent |
| `scan_document` | `document.write` | Checked file download, OCR storage/extraction, text to agent |
| `scan_code` | `document.write` | Local QR/barcode decoding through the OCR service |
| `search` | `agent.run` | Agent search over workspace documents |
| `translate` | `agent.run` | Agent request with target language prompt |
| `documents` | `document.read` | Real list of recent workspace documents |
| `reports` | `agent.run` | Agent request for a report/document |
| `approvals` | `tool.approve` | Real pending `tool_executions` list with Approve/Reject/View details |
| `history` | `conversation.read` | Recent activity log rows |
| `settings` | public | Linked workspace, role, bot and language status |
| `help` | public | Command and support text from the published menu |
| `skills` | `agent.run` | Real skill list for the assigned agent and user role |
| `automations` | `workflow.read` | Real workspace workflow list/status |
| `integrations` | `integration.read` | Real integration catalogue and connection state |
| `notifications` | public (linked for saving) | Real stored notification preferences with toggle buttons |

## 4. Agent tools as skills

- Discovered from `tools` joined with `agent_tools` for the selected agent (or the bot's default agent).
- Only tools enabled for that agent are listed.
- Existing tools from the workspace library appear automatically with their real category mapping via `skillCategoryForTool` (for example `gmail_*` → communication, `calendar_*` → calendar, `google_*` → Google Workspace, `browser_*` → browser automation, `document_*`/`ocr_*` → documents, task tools, analytics/report tools, notification tools, workflow tools).
- Example categories that become available when the workspace has the real tools enabled: send/read/search/draft email, calendar events and availability, Google Sheets/Drive, browser open/search/extract/fill/download/automation, document extraction and OCR, business reports, task management, reminders. They are not pre-registered when the tool is absent.
- Execution always goes through `executeTool` with the existing permission checks, schema validation, approval handling and `tool_executions` audit record.

## 5. Dashboard and API

- Dashboard tab **Integrations → Telegram → Skills**: agent selector, table of skills with category, source, permissions, approval flag, enabled/available state and Enable/Disable button.
- `GET /api/telegram/bots/:id/skills?agentId=` returns skills, categories and availability.
- `PUT /api/telegram/bots/:id/skills/:skillKey` toggles `enabled`, label and `roleVisibility` (owner/admin only).
- Built-in Telegram actions that are not implemented cannot be configured; a test covers this.

## 6. Execution flow

- `/run <skillKey> {json}` runs an enabled skill with the linked user's role. Role visibility and action permission are checked first.
- `/skills` lists only available, enabled skills the current role may see.
- A menu skill button calls `runAction('skill:' + key)` in the same way.
- If the skill needs no inputs, it executes immediately. If it needs inputs, the bot asks for the required fields as a guided input. If its tool requires approval, the tool engine creates a `pending_approval` execution and an approval card is sent.
- Results are sent back as real Telegram messages with the actual output or actual error text.

## 7. Tests performed (mocked Telegram API, real database)

From `tests/telegram-center.test.ts` (121 checks total):
- Skill discovery lists a real enabled agent tool.
- Built-in Telegram actions are listed with their permission.
- Disabled tools are not listed.
- A skill can be disabled per agent.
- Role visibility is stored and enforced: hidden from a member's `/skills` and blocked on `/run` (`/run` denial was tested with `current_time` restricted to owner).
- Unimplemented skill cannot be configured.
- Agent menu is generated from enabled skills.
- `/run current_time` executes and records the tool engine result as `success`.
- A menu skill with no inputs executes immediately.
- Approval-gated skill solves to `pending_approval` and shows an approval card.
- Role-limited skill hidden and denied.
- Settings/help/notifications commands and notification preference toggles use real data.
- Automations and integrations actions read and show real workspace data.

## 8. Limitations

- Skills that run workspace tools (Gmail, Drive, browser automation, etc.) were not run against live third-party accounts in this environment. Their mapping and permission gating were tested, but execution depends on the workspace having the tool and its integration connected.
- `availability` for agent tools is derived from the enabled mapping and configuration; it does not call remote providers to verify credentials.
- Categories are inferred from tool keys. A workspace tool with an unusual key may fall into "Other" until it follows the naming convention or is updated.
- Voice transcription and document OCR depend on the configured STT/OCR providers; supported languages are those of the selected provider.
