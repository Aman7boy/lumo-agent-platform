# LUMO Telegram Menu Builder Report

Date: 2026-12-21

## 1. Where to find it

- Workspace administrators: **Integrations → Telegram → Menu builder** (`src/pages/telegram-center.tsx`).
- Platform administrators: **Admin → Telegram** for the platform bot and all bots (`src/pages/admin-telegram.tsx`).

Access requires the existing workspace permission `deployment.write` (owner/admin). The API enforces the same permission; the UI never grants extra rights.

## 2. Menu types supported

### A. Bot commands
- Stored in the menu JSON as `commands: [{ command, description, action, enabled }]`.
- The catalog (`TELEGRAM_COMMAND_CATALOG` in `shared/telegram.ts`) includes `/start`, `/help`, `/menu`, `/chat`, `/skills`, `/automations`, `/integrations`, `/files` (`/documents`), `/reports`, `/settings`, `/status`, `/stop`, `/docs`.
- Administrators can enable or disable a command, rename it and change its description. The `action` is fixed to a real handler; unknown commands are not accepted.
- On publishing the **default** menu, Lumo sends the enabled commands to Telegram with `setMyCommands` (English by default). Command names and descriptions are validated against Telegram limits.
- A command in the menu configuration that differs from a built-in command is routed by its action, so a rename still runs the real handler.

### B. Reply keyboard
- Stored as `replyKeyboard: { enabled, itemIds[] }`.
- The builder lets the admin turn it on, choose which enabled buttons appear, and shows them inside the Telegram-style preview.
- Published via `reply_markup` with `keyboard`, `resize_keyboard: true`, `is_persistent: true`.
- Button labels are matched on the server to the configured action and then go through the same permission checks as inline buttons. It is a convenience UI, not an authorization layer.

### C. Inline keyboard
- Every button has a real `callback_data` in the `tc:` namespace (`tc:menu:<action>`, `tc:skill:<key>`, `tc:approve:<id>`, etc.).
- Actions with handlers: chat, voice, scan document, scan code, search, translate, documents, reports, approvals, history, settings, help, skills, automations, integrations, notifications, and any valid agent tool skill (`skill:<key>`).
- Buttons with no input requirement execute immediately (for example `current_time`). Skills that need arguments start a guided input step. Skills whose tool requires approval send an approval card and pause the execution.
- Menu actions that have no server handler are rejected when saving. A client cannot raise a menu item's required permission; the server derives it from the action definition.

## 3. Agent-specific menus

- Menu scope selector: **Bot default menu** or **Agent: <name>**.
- Stored per `(bot_id, agent_id)` using a unique expression index on `coalesce(agent_id, zero-uuid)`.
- If an agent menu is not saved yet, Lumo generates a draft from the agent's enabled skills (real tools from the tool registry) plus the standard actions. Internal actions that the member role cannot use are left out for non-owner previews.
- Each agent menu keeps its own versions and publish history.
- Templates exist for the example agent types in the specification (Personal, Marketing, Business, School Management) and others; templates are starting points. The admin must still keep only actions the agent is authorized to run. The server always checks the linked user's role on every tap.

## 4. Customization and personalization

- Create and edit menu items: label, description, action, enabled flag, order (up/down controls).
- Enable or disable an item.
- Choose a template to reset the draft.
- Use the skills list for the selected agent to see which skill actions are available.
- Role-based enforcement is handled by the server with `actionAllowed(action, identity)`. The menu shows only what the current role may use; the permission check runs again on every callback or reply-keyboard tap.
- Preview panel shows the welcome message, inline buttons and reply keyboard. Preview supports a language parameter and a public mode that hides internal actions (`GET /bots/:id/menu/preview?language=am&public=1`, used and tested server-side).

## 5. Localization

- Languages: English (`en`), Amharic (`am`), Afaan Oromoo (`om`), Tigrinya (`ti`); extensible list in `shared/telegram-i18n.ts`.
- Per-menu overrides: `localized[lang] = { welcomeMessage, helpMessage, labels: { itemId: label } }`.
- Missing text falls back to English.
- The linked user's language comes from the link token (optional) or is detected/normalized from Telegram's `language_code`; it is stored on `telegram_user_links.language`.
- The builder has a language selector to edit and preview translations for welcome text, help text and button labels.
- Bot system messages (linked, denied, approval, rate limit, etc.) have translations for all four languages. Non-English bot UI text was tested with Amharic.

## 6. Publish, preview and restore

- Save draft (`PUT /bots/:id/menu?agentId=`).
- Publish (`POST /bots/:id/menu/publish?agentId=`): validates the config, increments the menu version, records a row in `telegram_menu_versions`, updates the active menu, registers `setMyCommands` for the default menu. Publishing also syncs the bot command list.
- Restore (`POST /bots/:id/menu/versions/:version/restore?agentId=`): copies the old version back as the active menu and publishes it as a new version. Version rows store the full config snapshot.
- Validation rules include max 100 buttons, label length, valid action ids/skill keys, callback data limits, unique ids and valid command names.

## 7. Tests and verification (mocked Telegram API)

Covered in `tests/telegram-center.test.ts`:
- Menu save and draft vs publish, publish increments version, versions recorded.
- Unknown actions rejected on save; client cannot raise a permission.
- Draft labels/welcome saved; published menu sent with real inline keyboard; callback data within Telegram limits.
- Agent menu generated from enabled skills; saved separately from default; own publish version.
- Command pointing to unknown handler rejected; publishing default menu calls `setMyCommands` with configured commands.
- Localization applied in preview (limits preserved); public preview hides internal actions.
- Published agent menu sends persistent reply keyboard; user language messages used.
- Configured command runs real handler; reply keyboard label triggers real action.
- Role visibility hides a skill from a member and blocks `/run`.
- Server-side preview service and localisation validation were tested in that suite.

UI and server TypeScript typecheck and production build pass. The new Menu Builder screen was not visually inspected in a browser; check it manually in Integrations → Telegram → Menu builder.

## 8. Limitations

- Inline keyboard "back" flows after a callback show a fresh message rather than editing the previous message in some cases; `editMessageText` is used where supported by the handler.
- The reply keyboard label lookup uses the active language and enabled items. A custom reply label must match the configured menu label.
- Telegram Bot API limit: command names max 32 characters, `[a-z0-9_]`; descriptions max 256 characters. Invalid values are rejected by validation.
- Publishing `setMyCommands` is done for the default menu only, because Bot API command scope is per bot, not per agent. Agent-specific menus still work through inline/reply buttons, `/run`, and `/skills`.
