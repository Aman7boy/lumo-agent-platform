/**
 * Telegram skill catalogue helpers, shared by the API, the bot runtime and the
 * dashboard.
 *
 * A Telegram skill is either:
 *  - a built-in Telegram action that maps to a real handler in
 *    server/services/telegram-center.ts, or
 *  - an agent tool that is genuinely enabled for the assigned agent. The tool
 *    is executed through the normal Lumo tool engine, including approvals,
 *    schema validation and audit logging.
 *
 * Nothing here invents a skill: tools come from the workspace tool registry and
 * are filtered by the agent's enabled tools before they are ever shown.
 */

export type TelegramSkillCategory =
  | 'communication'
  | 'calendar'
  | 'google_workspace'
  | 'browser'
  | 'documents'
  | 'business_intelligence'
  | 'task_management'
  | 'notifications'
  | 'automation'
  | 'knowledge'
  | 'other';

export const TELEGRAM_SKILL_CATEGORY_LABELS: Record<TelegramSkillCategory, string> = {
  communication: 'Communication',
  calendar: 'Calendar and scheduling',
  google_workspace: 'Google Workspace',
  browser: 'Browser automation',
  documents: 'Documents and OCR',
  business_intelligence: 'Business intelligence',
  task_management: 'Task management',
  notifications: 'Notifications',
  automation: 'Workflow automation',
  knowledge: 'Knowledge and memory',
  other: 'Other',
};

export interface TelegramSkill {
  skillKey: string;
  name: string;
  description: string;
  category: TelegramSkillCategory;
  source: 'telegram_action' | 'agent_tool';
  requiredPermissions: string[];
  requiredIntegrations: string[];
  inputSchema: Record<string, any>;
  outputSchema: Record<string, any>;
  approvalRequired: boolean;
  enabled: boolean;
  available: boolean;
  availabilityNote: string | null;
  executionHandler: string;
  roleVisibility: string[];
  label: string | null;
}

export function isSkillAction(action: string): boolean {
  return action.startsWith('skill:');
}

export function skillKeyFromAction(action: string): string | null {
  if (!isSkillAction(action)) return null;
  const key = action.slice('skill:'.length);
  return /^[a-z][a-z0-9_]{1,63}$/.test(key) ? key : null;
}

export function skillAction(key: string): string {
  return `skill:${key}`;
}

export function isValidTelegramSkillKey(key: string): boolean {
  return /^[a-z][a-z0-9_]{1,63}$/.test(key);
}

/** Map a tool key to a stable skill category. No network or database call. */
export function skillCategoryForTool(key: string): TelegramSkillCategory {
  const lower = key.toLowerCase();
  if (lower.startsWith('browser_')) return 'browser';
  if (/(workflow|automation)/.test(lower)) return 'automation';
  if (/(gmail|email|mail|message|inbox|reply)/.test(lower)) return 'communication';
  if (/(calendar|event|schedule|meeting)/.test(lower)) return 'calendar';
  if (/(google|sheet|drive|docs|spreadsheet|slides)/.test(lower)) return 'google_workspace';
  if (/(document|ocr|pdf|scan|extract|table)/.test(lower)) return 'documents';
  if (/(task|todo|assign)/.test(lower)) return 'task_management';
  if (/(notif|reminder|alert)/.test(lower)) return 'notifications';
  if (/(report|sales|analytic|business|crm|invoice|finance)/.test(lower)) return 'business_intelligence';
  if (/(knowledge|memory|search)/.test(lower)) return 'knowledge';
  return 'other';
}

export function skillCategoryForAction(actionId: string): TelegramSkillCategory {
  switch (actionId) {
    case 'chat':
    case 'voice':
    case 'translate':
      return 'communication';
    case 'scan_document':
    case 'scan_code':
    case 'documents':
      return 'documents';
    case 'reports':
      return 'business_intelligence';
    case 'approvals':
    case 'notifications':
      return 'notifications';
    case 'automations':
      return 'automation';
    case 'search':
    case 'history':
      return 'knowledge';
    case 'skills':
    case 'integrations':
    case 'settings':
    case 'help':
      return 'other';
    default:
      return 'other';
  }
}

/** Normalise a tool row into a Telegram skill record. */
export function toolRowToSkill(row: {
  key: string;
  name: string;
  description: string;
  schema?: Record<string, any> | null;
  requires_approval?: boolean | null;
  integration_id?: string | null;
}): Omit<TelegramSkill, 'enabled' | 'available' | 'availabilityNote' | 'roleVisibility' | 'label'> {
  const category = skillCategoryForTool(row.key);
  return {
    skillKey: row.key,
    name: row.name || row.key,
    description: row.description || `Run ${row.name || row.key}.`,
    category,
    source: 'agent_tool',
    requiredPermissions: ['agent.run'],
    requiredIntegrations: row.integration_id ? [row.integration_id] : [],
    inputSchema: row.schema && typeof row.schema === 'object' ? row.schema : { type: 'object', properties: {} },
    outputSchema: { type: 'object', description: 'Result returned by the Lumo tool engine.' },
    approvalRequired: Boolean(row.requires_approval),
    executionHandler: 'tool_engine.executeTool',
  };
}
