/**
 * Telegram skill discovery and execution.
 *
 * Skills are never placeholders:
 *  - "telegram_action" skills map to the real action handlers in
 *    telegram-center.ts.
 *  - "agent_tool" skills come from the agent's enabled tools and run through
 *    the normal Lumo tool engine (schema validation, approvals, audit, usage).
 */
import { dbOne, withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { getAgentRuntime } from './agents.js';
import { executeTool, type RuntimeTool } from './tool-engine.js';
import {
  ACTION_BY_ID,
  TELEGRAM_ACTIONS,
  type TelegramActionId,
} from '../../shared/telegram.js';
import {
  TELEGRAM_SKILL_CATEGORY_LABELS,
  isValidTelegramSkillKey,
  skillCategoryForAction,
  toolRowToSkill,
  type TelegramSkill,
  type TelegramSkillCategory,
} from '../../shared/telegram-skills.js';
import { availableOcrLanguages } from './ocr/engine.js';

interface SkillSettingRow {
  skill_key: string;
  enabled: boolean;
  label: string | null;
  role_visibility: string[] | null;
}

async function builtinAvailability(orgId: string, actionId: TelegramActionId): Promise<{ available: boolean; note: string | null }> {
  if (actionId === 'voice') {
    try {
      const { resolveSttProvider } = await import('./stt.js');
      const provider = await resolveSttProvider(orgId);
      return provider
        ? { available: true, note: null }
        : { available: false, note: 'No speech-to-text provider is configured for this workspace.' };
    } catch {
      return { available: false, note: 'Speech-to-text provider status could not be checked.' };
    }
  }
  if (actionId === 'scan_document') {
    const languages = availableOcrLanguages();
    return languages.length
      ? { available: true, note: null }
      : { available: false, note: 'No OCR language model is installed on this server.' };
  }
  return { available: true, note: null };
}

function mergeSetting(skill: TelegramSkill, settings: Map<string, SkillSettingRow>): TelegramSkill {
  const setting = settings.get(skill.skillKey);
  if (!setting) return skill;
  return {
    ...skill,
    enabled: setting.enabled,
    label: setting.label,
    roleVisibility: setting.role_visibility ?? [],
  };
}

/**
 * Lists every skill that is genuinely available for this bot and agent.
 * Role visibility and enabled/disabled overrides are applied from the database.
 */
export async function listTelegramSkills(orgId: string, botId: string, agentId?: string | null): Promise<{
  skills: TelegramSkill[];
  categories: Record<TelegramSkillCategory, string>;
}> {
  const bot = await dbOne<{ id: string; org_id: string; agent_id: string | null }>(
    'SELECT id, org_id, agent_id FROM telegram_bots WHERE id = $1 AND org_id = $2',
    [botId, orgId],
  );
  if (!bot) throw ApiError.notFound('Telegram bot not found');
  const effectiveAgentId = agentId ?? bot.agent_id;

  const settingsRows = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<SkillSettingRow & { agent_id: string | null }>(
      `SELECT skill_key, enabled, label, role_visibility, agent_id FROM telegram_skill_settings WHERE org_id = $1 AND bot_id = $2`,
      [orgId, botId],
    );
    return rows;
  });
  const settings = new Map<string, SkillSettingRow>();
  for (const row of settingsRows) {
    if (row.agent_id === null) settings.set(row.skill_key, row);
  }
  for (const row of settingsRows) {
    if (effectiveAgentId && row.agent_id === effectiveAgentId) settings.set(row.skill_key, row);
  }

  const skills: TelegramSkill[] = [];
  for (const action of TELEGRAM_ACTIONS) {
    const availability = await builtinAvailability(orgId, action.id);
    skills.push(
      mergeSetting(
        {
          skillKey: action.id,
          name: action.label,
          description: action.description,
          category: skillCategoryForAction(action.id),
          source: 'telegram_action',
          requiredPermissions: action.permission ? [action.permission] : [],
          requiredIntegrations: [],
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', description: 'Reply sent back to Telegram by Lumo.' },
          approvalRequired: false,
          enabled: true,
          available: availability.available,
          availabilityNote: availability.note,
          executionHandler: 'telegram-center.runAction',
          roleVisibility: [],
          label: null,
        },
        settings,
      ),
    );
  }

  if (effectiveAgentId) {
    const agent = await dbOne<{ id: string }>(
      'SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL',
      [effectiveAgentId, orgId],
    );
    if (agent) {
      const tools = await withTenant({ orgId }, async (q) => {
        const { rows } = await q.query<any>(
          `SELECT t.key, t.name, t.description, t.schema, t.integration_id,
                  COALESCE(at.requires_approval, t.requires_approval) AS requires_approval
           FROM agent_tools at JOIN tools t ON t.id = at.tool_id
           WHERE at.agent_id = $1 AND at.enabled AND t.is_enabled
             AND (t.org_id = $2 OR t.org_id IS NULL)
           ORDER BY t.name`,
          [effectiveAgentId, orgId],
        );
        return rows;
      });
      for (const row of tools) {
        if (!isValidTelegramSkillKey(row.key)) continue;
        const mapped = toolRowToSkill({
          key: row.key,
          name: row.name,
          description: row.description,
          schema: row.schema,
          requires_approval: Boolean(row.requires_approval),
          integration_id: row.integration_id ?? null,
        });
        skills.push(
          mergeSetting(
            {
              ...mapped,
              enabled: true,
              available: true,
              availabilityNote: mapped.requiredIntegrations.length
                ? 'Requires a connected workspace integration when the tool is run.'
                : null,
              roleVisibility: [],
              label: null,
            },
            settings,
          ),
        );
      }
    }
  }

  return { skills, categories: TELEGRAM_SKILL_CATEGORY_LABELS };
}

export async function updateTelegramSkill(
  orgId: string,
  userId: string,
  botId: string,
  skillKey: string,
  patch: { enabled?: boolean; label?: string | null; roleVisibility?: string[] },
  agentId?: string | null,
) {
  if (!isValidTelegramSkillKey(skillKey)) throw ApiError.badRequest('Invalid skill key');
  const bot = await dbOne<{ id: string }>('SELECT id FROM telegram_bots WHERE id = $1 AND org_id = $2', [botId, orgId]);
  if (!bot) throw ApiError.notFound('Telegram bot not found');
  if (agentId) {
    const agent = await dbOne('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent) throw ApiError.notFound('Agent not found in this workspace');
  }
  const { skills } = await listTelegramSkills(orgId, botId, agentId ?? undefined);
  const known = skills.find((skill) => skill.skillKey === skillKey);
  if (!known) throw ApiError.notFound('Skill is not available for this bot and agent');

  const roles = patch.roleVisibility ? patch.roleVisibility.filter((role) => typeof role === 'string').slice(0, 8) : null;

  await withTenant({ orgId, userId }, async (q) => {
    const existing = await q.query<{ id: string }>(
      agentId
        ? 'SELECT id FROM telegram_skill_settings WHERE bot_id = $1 AND agent_id = $2 AND skill_key = $3'
        : 'SELECT id FROM telegram_skill_settings WHERE bot_id = $1 AND agent_id IS NULL AND skill_key = $2',
      agentId ? [botId, agentId, skillKey] : [botId, skillKey],
    );
    if (existing.rows.length) {
      await q.query(
        `UPDATE telegram_skill_settings
         SET enabled = COALESCE($2, enabled),
             label = CASE WHEN $3 THEN $4 ELSE label END,
             role_visibility = COALESCE($5, role_visibility),
             updated_by = $6, updated_at = now()
         WHERE id = $1`,
        [
          existing.rows[0]!.id,
          patch.enabled ?? null,
          patch.label !== undefined,
          patch.label?.trim().slice(0, 60) || null,
          roles,
          userId,
        ],
      );
    } else {
      await q.query(
        `INSERT INTO telegram_skill_settings (org_id, bot_id, agent_id, skill_key, enabled, label, role_visibility, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          orgId,
          botId,
          agentId ?? null,
          skillKey,
          patch.enabled ?? true,
          patch.label?.trim().slice(0, 60) || null,
          roles ?? [],
          userId,
        ],
      );
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'telegram.skill_updated',
      resourceType: 'telegram_skill',
      resourceId: `${botId}:${skillKey}`,
      metadata: { agentId: agentId ?? null, ...patch },
    });
  });
  return listTelegramSkills(orgId, botId, agentId ?? undefined);
}

export interface SkillExecutionOutcome {
  status: 'success' | 'pending_approval' | 'error';
  message: string;
  executionId: string | null;
  raw?: unknown;
}

function formatResult(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const text = JSON.stringify(value ?? null);
    return text.length > 3500 ? `${text.slice(0, 3500)}…` : text;
  } catch {
    return String(value);
  }
}

/** Runs one agent skill through the real tool engine. */
export async function executeTelegramSkill(
  orgId: string,
  agentId: string,
  userId: string | null,
  conversationId: string | null,
  skillKey: string,
  args: Record<string, unknown>,
): Promise<SkillExecutionOutcome> {
  if (!isValidTelegramSkillKey(skillKey)) throw ApiError.badRequest('Invalid skill key');
  const runtime = await getAgentRuntime(orgId, agentId);
  const tool = runtime.tools.find((entry) => entry.key === skillKey);
  if (!tool) {
    return {
      status: 'error',
      message: 'This skill is not enabled for the assigned agent.',
      executionId: null,
    };
  }
  const runtimeTool: RuntimeTool = {
    toolId: tool.toolId,
    key: tool.key,
    name: tool.name,
    description: tool.description,
    kind: tool.kind,
    schema: tool.schema ?? { type: 'object', properties: {} },
    config: tool.config ?? {},
    requiresApproval: tool.requiresApproval,
  };
  const result = await executeTool(
    runtimeTool,
    args,
    {
      orgId,
      agentId,
      userId,
      conversationId,
      permissions: runtime.agent.permissions,
    },
    // The Telegram approval card approves this execution explicitly, so the
    // first call must stop whenever the tool requires approval.
    { approved: false },
  );
  if (result.status === 'pending_approval') {
    return {
      status: 'pending_approval',
      message: 'This action needs your approval before it can run.',
      executionId: result.executionId,
    };
  }
  if (result.status === 'success') {
    return { status: 'success', message: formatResult(result.result), executionId: result.executionId, raw: result.result };
  }
  return {
    status: 'error',
    message: result.error ?? `The skill did not finish (${result.status}).`,
    executionId: result.executionId,
  };
}

export { skillCategoryForAction };
