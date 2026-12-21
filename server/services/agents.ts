import { withTenant, type Q } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { assertCanAddAgent } from './usage.js';

export interface AgentToolInput {
  toolId: string;
  requiresApproval?: boolean | null;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface AgentInput {
  name: string;
  description?: string | null;
  category?: string;
  purpose?: string | null;
  instructions: string;
  aiProviderId?: string | null;
  aiModel?: string | null;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  fallbackModel?: string | null;
  voiceProviderId?: string | null;
  voiceModelId?: string | null;
  voiceSettings?: Record<string, unknown>;
  memoryMode?: 'disabled' | 'conversation' | 'long_term' | 'organization';
  memoryConfig?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  template?: string | null;
  avatarColor?: string;
  status?: 'draft' | 'active';
  tools?: AgentToolInput[];
  knowledgeIds?: string[];
}

const AGENT_COLUMNS = `id, org_id, name, description, category, purpose, instructions, ai_provider_id, ai_model,
  temperature, max_tokens, top_p, fallback_model, voice_provider_id, voice_model_id, voice_settings,
  memory_mode, memory_config, permissions, status, template, avatar_color, created_by, created_at, updated_at`;

export function mapAgent(row: Record<string, any>) {
  return {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    description: row.description,
    category: row.category,
    purpose: row.purpose,
    instructions: row.instructions,
    aiProviderId: row.ai_provider_id,
    aiModel: row.ai_model,
    temperature: Number(row.temperature ?? 0.7),
    maxTokens: row.max_tokens,
    topP: Number(row.top_p ?? 1),
    fallbackModel: row.fallback_model,
    voiceProviderId: row.voice_provider_id,
    voiceModelId: row.voice_model_id,
    voiceSettings: row.voice_settings ?? {},
    memoryMode: row.memory_mode,
    memoryConfig: row.memory_config ?? {},
    permissions: row.permissions ?? {},
    status: row.status,
    template: row.template,
    avatarColor: row.avatar_color,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    providerName: row.provider_name ?? null,
    providerKind: row.provider_kind ?? null,
    conversationCount: Number(row.conversation_count ?? 0),
    toolCount: Number(row.tool_count ?? 0),
    lastActivityAt: row.last_activity_at ?? null,
  };
}

export async function listAgents(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT a.${AGENT_COLUMNS.split(', ').join(', a.')}, p.name AS provider_name, p.kind AS provider_kind,
              (SELECT COUNT(*)::int FROM conversations c WHERE c.agent_id = a.id) AS conversation_count,
              (SELECT COUNT(*)::int FROM agent_tools t WHERE t.agent_id = a.id AND t.enabled) AS tool_count,
              (SELECT MAX(c.last_message_at) FROM conversations c WHERE c.agent_id = a.id) AS last_activity_at
       FROM agents a LEFT JOIN ai_providers p ON p.id = a.ai_provider_id
       WHERE a.org_id = $1 AND a.deleted_at IS NULL
       ORDER BY a.created_at DESC`,
      [orgId],
    );
    return rows.map(mapAgent);
  });
}

export async function getAgentDetail(orgId: string, agentId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT a.${AGENT_COLUMNS.split(', ').join(', a.')}, p.name AS provider_name, p.kind AS provider_kind
       FROM agents a LEFT JOIN ai_providers p ON p.id = a.ai_provider_id
       WHERE a.id = $1 AND a.org_id = $2 AND a.deleted_at IS NULL`,
      [agentId, orgId],
    );
    const agent = rows[0];
    if (!agent) throw ApiError.notFound('Agent not found');

    const tools = await q.query(
      `SELECT at.id, at.tool_id, at.enabled, at.requires_approval, at.config,
              t.key, t.name, t.description, t.category, t.kind, t.schema, t.requires_approval AS tool_requires_approval
       FROM agent_tools at JOIN tools t ON t.id = at.tool_id
       WHERE at.agent_id = $1 ORDER BY t.name`,
      [agentId],
    );
    const knowledge = await q.query(
      `SELECT ks.id, ks.name, ks.type, ks.status, ks.chunk_count, ks.size_bytes
       FROM agent_knowledge ak JOIN knowledge_sources ks ON ks.id = ak.knowledge_source_id
       WHERE ak.agent_id = $1 ORDER BY ks.name`,
      [agentId],
    );
    const deployments = await q.query(
      `SELECT id, channel, status, public_key, config, last_error, last_activity_at, created_at
       FROM deployments WHERE agent_id = $1 ORDER BY created_at`,
      [agentId],
    );
    const models = agent.ai_provider_id
      ? await q.query(
          `SELECT id, model_id, display_name, capabilities FROM ai_models WHERE provider_id = $1 ORDER BY display_name`,
          [agent.ai_provider_id],
        )
      : { rows: [] };
    const providers = await q.query(
      `SELECT id, name, kind, is_system FROM ai_providers WHERE (org_id = $1 OR org_id IS NULL) AND is_enabled`,
      [orgId],
    );
    const voiceProviders = await q.query(
      `SELECT vp.id, vp.name, vp.kind, vp.is_system,
              (SELECT json_agg(json_build_object('id', vm.id, 'voiceId', vm.voice_id, 'displayName', vm.display_name, 'language', vm.language) ORDER BY vm.display_name)
               FROM voice_models vm WHERE vm.provider_id = vp.id) AS models
       FROM voice_providers vp WHERE (vp.org_id = $1 OR vp.org_id IS NULL) AND vp.is_enabled`,
      [orgId],
    );
    const stats = await q.query<{ conversations: number; messages: number; tools: number; last_at: string | null }>(
      `SELECT
         (SELECT COUNT(*)::int FROM conversations c WHERE c.agent_id = $1) AS conversations,
         (SELECT COUNT(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = $1) AS messages,
         (SELECT COUNT(*)::int FROM tool_executions te WHERE te.agent_id = $1) AS tools,
         (SELECT MAX(c.last_message_at) FROM conversations c WHERE c.agent_id = $1) AS last_at`,
      [agentId],
    );
    const versions = await q.query(
      `SELECT version, created_at FROM agent_versions WHERE agent_id = $1 ORDER BY version DESC LIMIT 10`,
      [agentId],
    );

    return {
      agent: mapAgent(agent),
      tools: tools.rows.map((row: any) => ({
        id: row.id,
        toolId: row.tool_id,
        key: row.key,
        name: row.name,
        description: row.description,
        category: row.category,
        kind: row.kind,
        enabled: row.enabled,
        requiresApproval: row.requires_approval ?? row.tool_requires_approval,
        schema: row.schema,
      })),
      knowledge: knowledge.rows.map((row: any) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        status: row.status,
        chunkCount: row.chunk_count,
        sizeBytes: Number(row.size_bytes ?? 0),
      })),
      deployments: deployments.rows.map((row: any) => ({
        id: row.id,
        channel: row.channel,
        status: row.status,
        publicKey: row.public_key,
        config: { ...row.config, secret_enc: undefined },
        lastError: row.last_error,
        lastActivityAt: row.last_activity_at,
      })),
      models: models.rows,
      providers: providers.rows,
      voiceProviders: voiceProviders.rows,
      stats: {
        conversations: stats.rows[0]?.conversations ?? 0,
        messages: stats.rows[0]?.messages ?? 0,
        toolExecutions: stats.rows[0]?.tools ?? 0,
        lastActivityAt: stats.rows[0]?.last_at ?? null,
      },
      versions: versions.rows,
    };
  });
}

async function assertProviderUsable(q: Q, orgId: string, providerId: string | null | undefined) {
  if (!providerId) return;
  const { rows } = await q.query<{ is_enabled: boolean }>(
    'SELECT is_enabled FROM ai_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)',
    [providerId, orgId],
  );
  if (!rows.length) throw ApiError.badRequest('Selected AI provider is not available in this workspace');
  if (!rows[0]!.is_enabled) throw ApiError.badRequest('Selected AI provider is disabled');
}

async function assertVoiceUsable(q: Q, orgId: string, providerId: string | null | undefined) {
  if (!providerId) return;
  const { rows } = await q.query('SELECT 1 FROM voice_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
    providerId,
    orgId,
  ]);
  if (!rows.length) throw ApiError.badRequest('Selected voice provider is not available in this workspace');
}

async function replaceTools(q: Q, orgId: string, agentId: string, tools: AgentToolInput[] | undefined) {
  if (tools === undefined) return;
  await q.query('DELETE FROM agent_tools WHERE agent_id = $1', [agentId]);
  for (const tool of tools) {
    const exists = await q.query('SELECT 1 FROM tools WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [tool.toolId, orgId]);
    if (!exists.rows.length) throw ApiError.badRequest('One of the selected tools is not available');
    await q.query(
      `INSERT INTO agent_tools (org_id, agent_id, tool_id, enabled, requires_approval, config)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (agent_id, tool_id) DO NOTHING`,
      [orgId, agentId, tool.toolId, tool.enabled ?? true, tool.requiresApproval ?? null, JSON.stringify(tool.config ?? {})],
    );
  }
}

async function replaceKnowledge(q: Q, orgId: string, agentId: string, knowledgeIds: string[] | undefined) {
  if (knowledgeIds === undefined) return;
  await q.query('DELETE FROM agent_knowledge WHERE agent_id = $1', [agentId]);
  for (const sourceId of knowledgeIds) {
    const exists = await q.query('SELECT 1 FROM knowledge_sources WHERE id = $1 AND org_id = $2', [sourceId, orgId]);
    if (!exists.rows.length) throw ApiError.badRequest('One of the selected knowledge sources is not available');
    await q.query(
      `INSERT INTO agent_knowledge (org_id, agent_id, knowledge_source_id) VALUES ($1, $2, $3)
       ON CONFLICT (agent_id, knowledge_source_id) DO NOTHING`,
      [orgId, agentId, sourceId],
    );
  }
}

export async function saveAgentVersion(q: Q, orgId: string, agentId: string, userId: string | null) {
  const agent = await q.query(`SELECT * FROM agents WHERE id = $1 AND org_id = $2`, [agentId, orgId]);
  if (!agent.rows.length) return;
  const tools = await q.query(
    'SELECT tool_id, enabled, requires_approval, config FROM agent_tools WHERE agent_id = $1',
    [agentId],
  );
  const knowledge = await q.query('SELECT knowledge_source_id FROM agent_knowledge WHERE agent_id = $1', [agentId]);
  const next = await q.query<{ next: number }>(
    'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM agent_versions WHERE agent_id = $1',
    [agentId],
  );
  const { password_hash, ...rest } = agent.rows[0] as Record<string, any>;
  await q.query(
    `INSERT INTO agent_versions (org_id, agent_id, version, snapshot, created_by) VALUES ($1, $2, $3, $4, $5)`,
    [orgId, agentId, next.rows[0]!.next, JSON.stringify({ agent: rest, tools: tools.rows, knowledge: knowledge.rows }), userId],
  );
}

export async function createAgent(orgId: string, userId: string, input: AgentInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Agent name is required');
  if (!input.instructions?.trim()) throw ApiError.badRequest('Agent instructions are required');
  await assertCanAddAgent(orgId);

  return withTenant({ orgId, userId }, async (q) => {
    await assertProviderUsable(q, orgId, input.aiProviderId);
    await assertVoiceUsable(q, orgId, input.voiceProviderId);
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO agents (org_id, name, description, category, purpose, instructions, ai_provider_id, ai_model,
                           temperature, max_tokens, top_p, fallback_model, voice_provider_id, voice_model_id,
                           voice_settings, memory_mode, memory_config, permissions, status, template,
                           avatar_color, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       RETURNING id`,
      [
        orgId,
        input.name.trim(),
        input.description?.trim() ?? null,
        input.category ?? 'custom',
        input.purpose?.trim() ?? null,
        input.instructions,
        input.aiProviderId ?? null,
        input.aiModel ?? null,
        input.temperature ?? 0.7,
        input.maxTokens ?? 1024,
        input.topP ?? 1,
        input.fallbackModel ?? null,
        input.voiceProviderId ?? null,
        input.voiceModelId ?? null,
        JSON.stringify(input.voiceSettings ?? { speed: 1, language: 'en' }),
        input.memoryMode ?? 'conversation',
        JSON.stringify(input.memoryConfig ?? { maxMessages: 20, autoSummarize: false }),
        JSON.stringify(input.permissions ?? { allowTools: true, requireApprovalForSensitive: true }),
        input.status === 'active' ? 'active' : 'draft',
        input.template ?? null,
        input.avatarColor ?? '#39FF14',
        userId,
      ],
    );
    const agentId = rows[0]!.id;
    await replaceTools(q, orgId, agentId, input.tools);
    await replaceKnowledge(q, orgId, agentId, input.knowledgeIds);
    await saveAgentVersion(q, orgId, agentId, userId);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'agent.created',
      resourceType: 'agent',
      resourceId: agentId,
      metadata: { name: input.name },
    });
    return { id: agentId };
  });
}

export async function updateAgent(orgId: string, userId: string, agentId: string, input: Partial<AgentInput>) {
  return withTenant({ orgId, userId }, async (q) => {
    const existing = await q.query('SELECT id FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!existing.rows.length) throw ApiError.notFound('Agent not found');
    if (input.aiProviderId !== undefined) await assertProviderUsable(q, orgId, input.aiProviderId);
    if (input.voiceProviderId !== undefined) await assertVoiceUsable(q, orgId, input.voiceProviderId);

    const fields: string[] = [];
    const values: unknown[] = [];
    const push = (column: string, value: unknown) => {
      if (value === undefined) return;
      values.push(value);
      fields.push(`${column} = $${values.length + 1}`);
    };
    push('name', input.name?.trim());
    push('description', input.description);
    push('category', input.category);
    push('purpose', input.purpose);
    push('instructions', input.instructions);
    push('ai_provider_id', input.aiProviderId);
    push('ai_model', input.aiModel);
    push('temperature', input.temperature);
    push('max_tokens', input.maxTokens);
    push('top_p', input.topP);
    push('fallback_model', input.fallbackModel);
    push('voice_provider_id', input.voiceProviderId);
    push('voice_model_id', input.voiceModelId);
    push('memory_mode', input.memoryMode);
    push('avatar_color', input.avatarColor);
    if (input.voiceSettings !== undefined) push('voice_settings', JSON.stringify(input.voiceSettings));
    if (input.memoryConfig !== undefined) push('memory_config', JSON.stringify(input.memoryConfig));
    if (input.permissions !== undefined) push('permissions', JSON.stringify(input.permissions));
    if (input.template !== undefined) push('template', input.template);

    if (fields.length) {
      values.push(agentId, orgId);
      await q.query(
        `UPDATE agents SET ${fields.join(', ')}, updated_at = now() WHERE id = $${values.length - 1} AND org_id = $${values.length}`,
        values,
      );
    }
    await replaceTools(q, orgId, agentId, input.tools);
    await replaceKnowledge(q, orgId, agentId, input.knowledgeIds);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'agent.updated',
      resourceType: 'agent',
      resourceId: agentId,
    });
    return { id: agentId };
  });
}

export async function setAgentStatus(
  orgId: string,
  userId: string,
  agentId: string,
  status: 'draft' | 'active' | 'paused' | 'archived',
) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ ai_provider_id: string | null; ai_model: string | null; instructions: string }>(
      'SELECT ai_provider_id, ai_model, instructions FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL',
      [agentId, orgId],
    );
    const agent = rows[0];
    if (!agent) throw ApiError.notFound('Agent not found');
    if (status === 'active') {
      if (!agent.ai_provider_id || !agent.ai_model) {
        throw ApiError.badRequest('Choose an AI provider and model before activating this agent');
      }
      if (!agent.instructions.trim()) throw ApiError.badRequest('Add instructions before activating this agent');
    }
    await q.query('UPDATE agents SET status = $1, updated_at = now() WHERE id = $2 AND org_id = $3', [status, agentId, orgId]);
    if (status === 'active') await saveAgentVersion(q, orgId, agentId, userId);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: `agent.${status}`,
      resourceType: 'agent',
      resourceId: agentId,
    });
    return { status };
  });
}

export async function deleteAgent(orgId: string, userId: string, agentId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE agents SET deleted_at = now(), status = 'archived', updated_at = now()
       WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL`,
      [agentId, orgId],
    );
    if (!rowCount) throw ApiError.notFound('Agent not found');
    await q.query(`UPDATE deployments SET status = 'disabled' WHERE agent_id = $1`, [agentId]);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'agent.deleted',
      resourceType: 'agent',
      resourceId: agentId,
    });
  });
}

export async function duplicateAgent(orgId: string, userId: string, agentId: string) {
  await assertCanAddAgent(orgId);
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<Record<string, any>>(
      'SELECT * FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL',
      [agentId, orgId],
    );
    const agent = rows[0];
    if (!agent) throw ApiError.notFound('Agent not found');
    const created = await q.query<{ id: string }>(
      `INSERT INTO agents (org_id, name, description, category, purpose, instructions, ai_provider_id, ai_model,
                           temperature, max_tokens, top_p, fallback_model, voice_provider_id, voice_model_id,
                           voice_settings, memory_mode, memory_config, permissions, status, template, avatar_color, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'draft',$19,$20,$21) RETURNING id`,
      [
        orgId,
        `${agent.name} (copy)`,
        agent.description,
        agent.category,
        agent.purpose,
        agent.instructions,
        agent.ai_provider_id,
        agent.ai_model,
        agent.temperature,
        agent.max_tokens,
        agent.top_p,
        agent.fallback_model,
        agent.voice_provider_id,
        agent.voice_model_id,
        JSON.stringify(agent.voice_settings ?? {}),
        agent.memory_mode,
        JSON.stringify(agent.memory_config ?? {}),
        JSON.stringify(agent.permissions ?? {}),
        agent.template,
        agent.avatar_color,
        userId,
      ],
    );
    const newId = created.rows[0]!.id;
    await q.query(
      `INSERT INTO agent_tools (org_id, agent_id, tool_id, enabled, requires_approval, config)
       SELECT org_id, $2, tool_id, enabled, requires_approval, config FROM agent_tools WHERE agent_id = $1`,
      [agentId, newId],
    );
    await q.query(
      `INSERT INTO agent_knowledge (org_id, agent_id, knowledge_source_id)
       SELECT org_id, $2, knowledge_source_id FROM agent_knowledge WHERE agent_id = $1`,
      [agentId, newId],
    );
    await saveAgentVersion(q, orgId, newId, userId);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'agent.duplicated',
      resourceType: 'agent',
      resourceId: newId,
      metadata: { from: agentId },
    });
    return { id: newId };
  });
}

export interface AgentRuntime {
  agent: Record<string, any>;
  provider: Record<string, any> | null;
  tools: {
    id: string;
    key: string;
    name: string;
    description: string;
    kind: 'builtin' | 'http' | 'integration';
    schema: any;
    config: any;
    requiresApproval: boolean;
    toolId: string;
  }[];
  knowledgeIds: string[];
}

/** Full configuration needed to run an agent. Always scoped to one org. */
export async function getAgentRuntime(orgId: string, agentId: string): Promise<AgentRuntime> {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query('SELECT * FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    const agent = rows[0];
    if (!agent) throw ApiError.notFound('Agent not found');
    if (agent.status !== 'active' && agent.status !== 'draft') {
      throw ApiError.badRequest(`This agent is ${agent.status} and cannot run conversations`);
    }
    const provider = agent.ai_provider_id
      ? (await q.query('SELECT * FROM ai_providers WHERE id = $1', [agent.ai_provider_id])).rows[0] ?? null
      : null;
    const tools = await q.query(
      `SELECT t.id AS tool_id, t.key, t.name, t.description, t.kind, t.schema, t.config, t.integration_id,
              COALESCE(at.requires_approval, t.requires_approval) AS requires_approval, at.enabled
       FROM agent_tools at JOIN tools t ON t.id = at.tool_id
       WHERE at.agent_id = $1 AND at.enabled AND t.is_enabled`,
      [agentId],
    );
    const knowledgeIds = (
      await q.query<{ knowledge_source_id: string }>('SELECT knowledge_source_id FROM agent_knowledge WHERE agent_id = $1', [
        agentId,
      ])
    ).rows.map((row) => row.knowledge_source_id);
    return {
      agent,
      provider,
      tools: tools.rows.map((row: any) => {
        // Agents never receive a connection id. The runtime config names
        // only the workspace integration and the action; the gateway
        // resolves the workspace-owned connection at call time.
        const { credentialId: _hidden, ...safeConfig } = (row.config ?? {}) as Record<string, any>;
        return {
          id: row.key,
          toolId: row.tool_id,
          key: row.key,
          name: row.name,
          description: row.description,
          kind: row.kind,
          schema: row.schema,
          config: { ...safeConfig, integrationId: safeConfig.integrationId ?? row.integration_id ?? undefined },
          requiresApproval: Boolean(row.requires_approval),
        };
      }),
      knowledgeIds,
    };
  });
}
