/** Shared Telegram Integration Center definitions.
 *
 * These constants are used by the API, the webhook engine and the dashboard,
 * so a menu item can never exist in the UI without a server-side handler.
 */
import { normalizeTelegramLanguage, type TelegramLanguage } from './telegram-i18n.js';
import { isValidTelegramSkillKey, skillAction, skillKeyFromAction } from './telegram-skills.js';

export type TelegramActionId =
  | 'chat'
  | 'voice'
  | 'scan_document'
  | 'scan_code'
  | 'search'
  | 'translate'
  | 'documents'
  | 'reports'
  | 'approvals'
  | 'history'
  | 'settings'
  | 'help'
  | 'skills'
  | 'automations'
  | 'integrations'
  | 'notifications';

export interface TelegramActionDefinition {
  id: TelegramActionId;
  label: string;
  description: string;
  /** Existing Lumo permission required to use the action, or null for public. */
  permission: string | null;
  /** Commands or prompts the bot sends when the action is chosen. */
  prompt: string;
}

/** Every action must map to a real handler in telegram-center.ts. */
export const TELEGRAM_ACTIONS: TelegramActionDefinition[] = [
  {
    id: 'chat',
    label: 'Chat with AI',
    description: 'Send a message to the assigned agent.',
    permission: 'agent.run',
    prompt: 'Send your question and I will ask the assigned AI agent.',
  },
  {
    id: 'voice',
    label: 'Send voice message',
    description: 'Transcribe a voice message through the existing STT provider.',
    permission: 'agent.run',
    prompt: 'Send a voice message. I will transcribe it with the workspace STT provider, then answer in text.',
  },
  {
    id: 'scan_document',
    label: 'Scan document',
    description: 'OCR a photo or file with the document intelligence engine.',
    permission: 'document.write',
    prompt: 'Send a photo or a PDF. I will extract the real text and use it as context for the agent.',
  },
  {
    id: 'scan_code',
    label: 'Scan QR / barcode',
    description: 'Decode QR codes and barcodes with the local decoder.',
    permission: 'document.write',
    prompt: 'Send a clear photo of a QR code or barcode. I will decode the real payload.',
  },
  {
    id: 'search',
    label: 'Search information',
    description: 'Search organization documents through the agent.',
    permission: 'agent.run',
    prompt: 'What would you like to search for? The agent will search the workspace.',
  },
  {
    id: 'translate',
    label: 'Translate',
    description: 'Translate text with the assigned agent.',
    permission: 'agent.run',
    prompt: 'Send the text to translate and name the target language: English, Amharic, Afaan Oromoo or Tigrinya.',
  },
  {
    id: 'documents',
    label: 'Read documents',
    description: 'List recent organization documents.',
    permission: 'document.read',
    prompt: '',
  },
  {
    id: 'reports',
    label: 'Create report',
    description: 'Ask the agent to create a report or document.',
    permission: 'agent.run',
    prompt: 'Describe the report you want. Example: "Monthly sales report for January 2026".',
  },
  {
    id: 'approvals',
    label: 'Approvals',
    description: 'Review pending tool approvals.',
    permission: 'tool.approve',
    prompt: '',
  },
  {
    id: 'history',
    label: 'Activity history',
    description: 'Show recent agent activity.',
    permission: 'conversation.read',
    prompt: '',
  },
  {
    id: 'settings',
    label: 'Settings',
    description: 'Show workspace and account-link status.',
    permission: null,
    prompt: '',
  },
  {
    id: 'help',
    label: 'Help',
    description: 'Show commands and support information.',
    permission: null,
    prompt: '',
  },
  {
    id: 'skills',
    label: 'Skills',
    description: 'List the real skills your assigned agent can run from Telegram.',
    permission: 'agent.run',
    prompt: '',
  },
  {
    id: 'automations',
    label: 'Automations',
    description: 'List workflows and recent execution status for this workspace.',
    permission: 'workflow.read',
    prompt: '',
  },
  {
    id: 'integrations',
    label: 'Integrations',
    description: 'Show the connected and configured workspace integrations.',
    permission: 'integration.read',
    prompt: '',
  },
  {
    id: 'notifications',
    label: 'Notifications',
    description: 'Choose which Telegram notifications you receive.',
    permission: null,
    prompt: '',
  },
];

export const ACTION_BY_ID = Object.fromEntries(TELEGRAM_ACTIONS.map((action) => [action.id, action])) as Record<
  TelegramActionId,
  TelegramActionDefinition
>;

export type TelegramTemplateId = 'general' | 'business' | 'support' | 'personal' | 'marketing' | 'school';

export interface TelegramMenuItem {
  id: string;
  label: string;
  /** Built-in action id or "skill:<tool_key>". */
  action: string;
  enabled: boolean;
  permission: string | null;
  category?: string;
  /** Roles that can see this button. Empty means every role with the permission. */
  roles?: string[];
  /** Set for skill items. */
  skillKey?: string;
}

export interface TelegramReplyKeyboardConfig {
  enabled: boolean;
  /** Menu item ids shown as persistent reply keyboard buttons. */
  itemIds: string[];
}

export interface TelegramLanguageOverrides {
  welcomeMessage?: string;
  helpMessage?: string;
  defaultResponse?: string;
  /** Button labels by menu item id. */
  labels?: Record<string, string>;
  /** Command descriptions by command name. */
  commandDescriptions?: Record<string, string>;
}

export interface TelegramCommandConfig {
  command: string;
  description: string;
  /** Built-in command handler ("start", "menu", "help", "status", "unlink", "stop") or action id. */
  action: string;
  enabled: boolean;
}

export interface TelegramMenuConfig {
  template: TelegramTemplateId;
  welcomeMessage: string;
  helpMessage: string;
  defaultResponse: string;
  items: TelegramMenuItem[];
  commands?: TelegramCommandConfig[];
  replyKeyboard?: TelegramReplyKeyboardConfig;
  localized?: Partial<Record<TelegramLanguage, TelegramLanguageOverrides>>;
}

export interface TelegramMenuTemplate {
  id: TelegramTemplateId;
  label: string;
  description: string;
  actions: TelegramActionId[];
}

export const TELEGRAM_MENU_TEMPLATES: TelegramMenuTemplate[] = [
  {
    id: 'general',
    label: 'General AI assistant',
    description: 'Chat, voice, scanning, documents, reports, approvals, skills, automations and settings.',
    actions: [
      'chat',
      'voice',
      'scan_document',
      'scan_code',
      'search',
      'translate',
      'reports',
      'documents',
      'skills',
      'automations',
      'integrations',
      'notifications',
      'approvals',
      'history',
      'settings',
      'help',
    ],
  },
  {
    id: 'personal',
    label: 'Personal agent',
    description: 'Chat, documents, translation, reports, automations and settings.',
    actions: ['chat', 'voice', 'documents', 'search', 'translate', 'reports', 'automations', 'skills', 'settings', 'help'],
  },
  {
    id: 'marketing',
    label: 'Marketing agent',
    description: 'Research, reports, documents, automations and skills.',
    actions: ['chat', 'search', 'reports', 'documents', 'automations', 'skills', 'notifications', 'settings', 'help'],
  },
  {
    id: 'business',
    label: 'Business agent',
    description: 'Business data, reports, documents, approvals and automations.',
    actions: [
      'chat',
      'search',
      'documents',
      'reports',
      'skills',
      'automations',
      'approvals',
      'history',
      'integrations',
      'settings',
      'help',
    ],
  },
  {
    id: 'school',
    label: 'School management agent',
    description: 'Documents, scanning, reports, announcements and approvals.',
    actions: ['chat', 'voice', 'documents', 'scan_document', 'reports', 'skills', 'automations', 'approvals', 'settings', 'help'],
  },
  {
    id: 'support',
    label: 'Customer support',
    description: 'Public-safe support options. No internal tools.',
    actions: ['chat', 'documents', 'help'],
  },
];

export const TELEGRAM_CALLBACK_PREFIX = 'tc';

export function callbackData(action: string): string {
  return `${TELEGRAM_CALLBACK_PREFIX}:${action}`;
}

export function parseCallbackData(data: string): string | null {
  if (!data.startsWith(`${TELEGRAM_CALLBACK_PREFIX}:`)) return null;
  const action = data.slice(TELEGRAM_CALLBACK_PREFIX.length + 1);
  return /^[a-z_]{1,32}$/.test(action) ? action : null;
}

/** Built-in commands a bot can expose. Commands can be renamed in the menu config. */
export const TELEGRAM_COMMAND_CATALOG: { command: string; description: string; action: string }[] = [
  { command: 'start', description: 'Show the main menu', action: 'start' },
  { command: 'menu', description: 'Show the main menu', action: 'menu' },
  { command: 'help', description: 'How this bot works', action: 'help' },
  { command: 'chat', description: 'Talk to the assigned agent', action: 'chat' },
  { command: 'skills', description: 'List and run agent skills', action: 'skills' },
  { command: 'automations', description: 'List workflows and recent runs', action: 'automations' },
  { command: 'integrations', description: 'Show connected integrations', action: 'integrations' },
  { command: 'files', description: 'List recent documents', action: 'documents' },
  { command: 'reports', description: 'Create a report with the agent', action: 'reports' },
  { command: 'approvals', description: 'Review pending approvals', action: 'approvals' },
  { command: 'settings', description: 'Show account and notification settings', action: 'settings' },
  { command: 'status', description: 'Show your access status', action: 'status' },
  { command: 'stop', description: 'Stop waiting for a skill input', action: 'stop' },
  { command: 'unlink', description: 'Unlink your Lumo account', action: 'unlink' },
];

export const TELEGRAM_BUILTIN_COMMAND_ACTIONS = ['start', 'menu', 'status', 'unlink', 'stop', 'help'] as const;

export function defaultCommands(template: TelegramTemplateId = 'general'): TelegramCommandConfig[] {
  const allowedActions = new Set<string>(template === 'support' ? ['chat', 'documents', 'help'] : []);
  const items = TELEGRAM_MENU_TEMPLATES.find((entry) => entry.id === template)?.actions ?? [];
  for (const action of items) allowedActions.add(action);
  return TELEGRAM_COMMAND_CATALOG.filter((entry) => {
    if (['start', 'menu', 'help', 'status', 'unlink', 'stop'].includes(entry.command)) return true;
    return allowedActions.has(entry.action);
  }).map((entry) => ({ ...entry, enabled: true }));
}

export function defaultReplyKeyboard(template: TelegramTemplateId, itemIds: string[]): TelegramReplyKeyboardConfig {
  return { enabled: false, itemIds: itemIds.slice(0, 8) };
}

export interface MenuBuildSkill {
  key: string;
  name: string;
}

export const MAX_MENU_ITEMS = 20;

export function menuConfigForTemplate(
  template: TelegramTemplateId,
  botName: string,
  overrides: {
    welcomeMessage?: string | null;
    helpMessage?: string | null;
    skills?: MenuBuildSkill[];
  } = {},
): TelegramMenuConfig {
  const definition = TELEGRAM_MENU_TEMPLATES.find((item) => item.id === template) ?? TELEGRAM_MENU_TEMPLATES[0]!;
  const baseItems: TelegramMenuItem[] = definition.actions.map((actionId) => {
    const action = ACTION_BY_ID[actionId];
    return {
      id: actionId,
      label: action.label,
      action: actionId,
      enabled: true,
      permission: action.permission,
    };
  });
  const used = new Set(baseItems.map((item) => item.action));
  for (const skill of overrides.skills ?? []) {
    if (baseItems.length >= MAX_MENU_ITEMS) break;
    if (!isValidTelegramSkillKey(skill.key) || used.has(skillAction(skill.key))) continue;
    used.add(skillAction(skill.key));
    baseItems.push({
      id: skill.key,
      label: skill.name.slice(0, 40) || skill.key,
      action: skillAction(skill.key),
      enabled: true,
      permission: 'agent.run',
      skillKey: skill.key,
    });
  }
  const itemIds = baseItems.map((item) => item.id);
  return {
    template: definition.id,
    welcomeMessage:
      overrides.welcomeMessage?.trim() ||
      `Welcome to ${botName}. Choose an option from the menu, or type a message to talk to the AI agent.`,
    helpMessage:
      overrides.helpMessage?.trim() ||
      'Commands: /start shows the menu, /help shows this text, /menu shows the menu again, /skills lists agent skills, /unlink removes your linked account and /status shows your access.',
    defaultResponse: 'Please choose an option from the menu, or send a message.',
    items: baseItems,
    commands: defaultCommands(definition.id),
    replyKeyboard: defaultReplyKeyboard(definition.id, itemIds),
    localized: {},
  };
}

/** Resolve a menu configuration for one language, with English fallback. */
export function localizeMenuConfig(config: TelegramMenuConfig, languageInput: string | null | undefined): TelegramMenuConfig {
  const language = normalizeTelegramLanguage(languageInput);
  const overrides = language === 'en' ? undefined : config.localized?.[language];
  if (!overrides) return config;
  return {
    ...config,
    welcomeMessage: overrides.welcomeMessage?.trim() || config.welcomeMessage,
    helpMessage: overrides.helpMessage?.trim() || config.helpMessage,
    defaultResponse: overrides.defaultResponse?.trim() || config.defaultResponse,
    items: config.items.map((item) => ({
      ...item,
      label: overrides.labels?.[item.id]?.trim() || item.label,
    })),
    commands: config.commands?.map((command) => ({
      ...command,
      description: overrides.commandDescriptions?.[command.command]?.trim() || command.description,
    })),
  };
}

/** Effective permission for a menu item. Skill items always need agent.run. */
export function permissionForMenuItem(action: string): string | null {
  if (ACTION_BY_ID[action as TelegramActionId]) return ACTION_BY_ID[action as TelegramActionId]!.permission;
  if (skillKeyFromAction(action)) return 'agent.run';
  return null;
}

/** Telegram limits a start payload and callback_data to 64 bytes. */
export function telegramDeepLink(username: string, token: string): string {
  return `https://t.me/${username.replace(/^@/, '')}?start=${encodeURIComponent(token)}`;
}
