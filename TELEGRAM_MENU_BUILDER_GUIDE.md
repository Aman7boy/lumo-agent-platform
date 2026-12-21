# Telegram Menu Builder Guide

The menu is stored per bot in the database. Code, dashboards and the webhook read the same
definitions from `shared/telegram.ts`, so the builder cannot offer an action without a real
handler.

## Templates

| Template | Buttons |
| --- | --- |
| General AI assistant | Chat, voice, scan document, scan QR/barcode, search, translate, reports, documents, approvals, history, settings, help |
| Business operations | Chat, search, documents, reports, approvals, history, settings, help |
| Customer support | Chat, documents, help (public-safe) |

Templates are starting points. Change labels, enable or disable buttons, and reorder them.

## Actions and permissions

| Action | Handler | Permission |
| --- | --- | --- |
| `chat` | Existing agent engine | `agent.run` |
| `voice` | Existing STT then agent | `agent.run` |
| `scan_document` | Real download + OCR + agent | `document.write` |
| `scan_code` | Real download + ZXing | `document.write` |
| `search` | Agent prompt | `agent.run` |
| `translate` | Agent prompt | `agent.run` |
| `reports` | Agent prompt | `agent.run` |
| `documents` | Real `ocr_documents` list | `document.read` |
| `approvals` | Real pending `tool_executions` | `tool.approve` |
| `history` | Real activity log | `conversation.read` |
| `settings` | Link and role status | public |
| `help` | Help text | public |

Permissions are set on the server from this table. The API rejects a client that tries to
change a permission, and the webhook re-checks the linked user's role at press time.

## Draft, publish and versions

1. Edit the menu. The changes stay in `telegram_menus.draft_config`.
2. **Save draft** writes without affecting live users.
3. **Publish** validates the draft, copies it to `published_config`, increments
   `published_version` and inserts an immutable row in `telegram_menu_versions`.
4. **Restore vN** loads the old configuration and publishes it as a new version. History is
   never rewritten.

The live bot reads `published_config`. If no menu is stored, it falls back to the default
General template.

## Telegram limits enforced

- At most 20 buttons.
- Label at most 40 characters (Telegram allows 64; the builder is stricter).
- Callback data is `tc:<action>`, at most 64 bytes.
- Two buttons per row.
- Callback data contains no user, tenant, role or approval payload except the approval id,
  which is re-checked against the organization.
- Welcome text is truncated to 4000 characters before sending.
- `setMyCommands` is refreshed on publish with `/start`, `/menu`, `/help`, `/status`, `/unlink`.

## Dynamic visibility

The keyboard is filtered before it is sent:

- Public, unlinked users: only public actions, currently chat and help.
- Linked users: only actions their workspace role allows.
- Groups: approvals, documents, scans and barcodes are never shown.
- Disabled items are hidden.

Hiding is only cosmetic. Pressing a crafted callback still goes through `actionAllowed` and
can be denied with an honest message and an activity-log entry.

## Preview

The builder shows a Telegram-style preview of the welcome text and the enabled buttons in a
two-column layout. The preview is local; it does not send a message to Telegram.

## Large menus

There are at most 20 items, so no pagination is needed for the bot menu. The document list
and approvals list are capped at 10 and 5 rows. Pagination helpers remain available in
`telegram-menu.ts` for other submenus.
