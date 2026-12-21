import { withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { recordAudit } from '../lib/audit.js';
import { emptySchema } from '../lib/json-schema.js';

export interface HttpToolInput {
  name: string;
  description: string;
  key?: string;
  category?: string;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  schema?: Record<string, any>;
  requiresApproval?: boolean;
  isEnabled?: boolean;
}

function slugifyKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

export async function listTools(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT t.id, t.key, t.name, t.description, t.category, t.kind, t.schema, t.config, t.requires_approval,
              t.is_system, t.is_enabled, t.integration_id, t.created_at,
              (SELECT COUNT(*)::int FROM agent_tools at WHERE at.tool_id = t.id) AS agent_count,
              (SELECT COUNT(*)::int FROM tool_executions te WHERE te.tool_id = t.id) AS execution_count
       FROM tools t
       WHERE (t.org_id = $1 OR t.org_id IS NULL)
       ORDER BY t.is_system DESC, t.created_at DESC`,
      [orgId],
    );
    return rows.map((row: any) => ({
      id: row.id,
      key: row.key,
      name: row.name,
      description: row.description,
      category: row.category,
      kind: row.kind,
      schema: row.schema,
      config: row.kind === 'http' ? { ...row.config, headers: undefined } : row.kind === 'integration' ? { provider: row.config?.provider, toolkit: row.config?.toolkit, toolSlug: row.config?.toolSlug, risk: row.config?.risk, integrationId: row.config?.integrationId ?? row.integration_id, operations: row.config?.operations, actionId: row.config?.actionId, outputSchema: row.config?.outputSchema } : {},
      requiresApproval: row.requires_approval,
      isSystem: row.is_system,
      isEnabled: row.is_enabled,
      integrationId: row.integration_id,
      agentCount: row.agent_count,
      executionCount: row.execution_count,
      createdAt: row.created_at,
    }));
  });
}

async function validateHttpConfig(input: { url?: string; method?: string }): Promise<string> {
  if (!input.url?.trim()) throw ApiError.badRequest('Request URL is required');
  if (!/^https?:\/\//i.test(input.url)) throw ApiError.badRequest('URL must start with http:// or https://');
  // Placeholders are replaced so URL validation sees a concrete address.
  const probe = input.url.replace(/\{\{\s*[\w.]+\s*\}\}/g, 'value');
  try {
    await assertSafeUrl(probe);
  } catch (error) {
    throw ApiError.badRequest((error as Error).message);
  }
  const method = (input.method ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    throw ApiError.badRequest('Unsupported HTTP method');
  }
  return method;
}

export async function createTool(orgId: string, userId: string, input: HttpToolInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Tool name is required');
  if (!input.description?.trim()) throw ApiError.badRequest('Describe what this tool does so the agent can use it');
  const method = await validateHttpConfig(input);
  const baseKey = slugifyKey(input.key || input.name);

  return withTenant({ orgId, userId }, async (q) => {
    let key = baseKey;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const clash = await q.query('SELECT 1 FROM tools WHERE key = $1 AND (org_id = $2 OR org_id IS NULL)', [key, orgId]);
      if (!clash.rows.length) break;
      key = `${baseKey}_${Math.random().toString(36).slice(2, 5)}`;
    }
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO tools (org_id, key, name, description, category, kind, schema, config, requires_approval, is_enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,'http',$6,$7,$8,$9,$10) RETURNING id`,
      [
        orgId,
        key,
        input.name.trim(),
        input.description.trim(),
        input.category?.trim() || 'Custom',
        JSON.stringify(input.schema ?? emptySchema()),
        JSON.stringify({
          method,
          url: input.url.trim(),
          headers: input.headers ?? {},
          query: input.query ?? {},
          body: input.body,
          timeoutMs: input.timeoutMs ?? 20000,
        }),
        input.requiresApproval ?? true,
        input.isEnabled ?? true,
        userId,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'tool.created',
      resourceType: 'tool',
      resourceId: rows[0]!.id,
      metadata: { key, method },
    });
    return { id: rows[0]!.id, key };
  });
}

export async function updateTool(orgId: string, userId: string, toolId: string, input: Partial<HttpToolInput>) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM tools WHERE id = $1 AND org_id = $2', [toolId, orgId]);
    const existing = rows[0];
    if (!existing) throw ApiError.notFound('Tool not found');
    if (existing.is_system) throw ApiError.forbidden('Platform tools cannot be edited.', 'system_tool_readonly');

    if (input.url) await validateHttpConfig({ url: input.url, method: input.method });
    const config = {
      ...existing.config,
      ...(input.method ? { method: input.method.toUpperCase() } : {}),
      ...(input.url ? { url: input.url.trim() } : {}),
      ...(input.headers ? { headers: input.headers } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    };
    await q.query(
      `UPDATE tools SET name = COALESCE($2, name), description = COALESCE($3, description),
              category = COALESCE($4, category), schema = COALESCE($5, schema), config = $6,
              requires_approval = COALESCE($7, requires_approval), is_enabled = COALESCE($8, is_enabled), updated_at = now()
       WHERE id = $1`,
      [
        toolId,
        input.name?.trim() || null,
        input.description?.trim() || null,
        input.category?.trim() || null,
        input.schema ? JSON.stringify(input.schema) : null,
        JSON.stringify(config),
        input.requiresApproval ?? null,
        input.isEnabled ?? null,
      ],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'tool.updated', resourceType: 'tool', resourceId: toolId });
    return { id: toolId };
  });
}

export async function deleteTool(orgId: string, userId: string, toolId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ is_system: boolean }>('SELECT is_system FROM tools WHERE id = $1 AND org_id = $2', [
      toolId,
      orgId,
    ]);
    if (!rows.length) throw ApiError.notFound('Tool not found');
    if (rows[0]!.is_system) throw ApiError.forbidden('Platform tools cannot be deleted.', 'system_tool_readonly');
    await q.query('DELETE FROM tools WHERE id = $1', [toolId]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'tool.deleted', resourceType: 'tool', resourceId: toolId });
  });
}

export async function testHttpTool(orgId: string, toolId: string, sampleArgs: Record<string, any>) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM tools WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [toolId, orgId]);
    const tool = rows[0];
    if (!tool) throw ApiError.notFound('Tool not found');
    if (tool.kind === 'integration') throw ApiError.badRequest('Integration tools cannot be tested this way');
    const { executeTool } = await import('./tool-engine.js');
    const result = await executeTool(
      {
        toolId: tool.id,
        key: tool.key,
        name: tool.name,
        description: tool.description,
        kind: tool.kind === 'builtin' ? 'builtin' : 'http',
        schema: tool.schema,
        config: tool.config,
        requiresApproval: false,
      },
      sampleArgs,
      { orgId, agentId: null, userId: null, conversationId: null, permissions: { allowTools: true } },
      { approved: true },
    );
    return result;
  });
}
