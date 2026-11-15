import { withTenant, type Q } from '../db/index.js';
import { embedOne, toVectorLiteral } from './embeddings.js';

export interface MemoryHit {
  id: string;
  key: string;
  value: string;
  scope: string;
  importance: number;
  score: number;
}

export async function saveMemory(
  q: Q,
  params: {
    orgId: string;
    agentId: string;
    userId: string | null;
    key: string;
    value: string;
    scope?: 'user' | 'organization';
    importance?: number;
  },
): Promise<{ id: string }> {
  const scope = params.scope === 'organization' ? 'organization' : 'user';
  if (scope === 'user' && !params.userId) {
    throw new Error('User scoped memory requires an authenticated user');
  }
  const { vector } = await embedOne(params.orgId, `${params.key}: ${params.value}`);
  const existing = await q.query<{ id: string }>(
    `SELECT id FROM agent_memory
     WHERE agent_id = $1 AND scope = $2 AND key = $3
       AND ($2 = 'organization' OR user_id = $4)
     LIMIT 1`,
    [params.agentId, scope, params.key.slice(0, 200), scope === 'organization' ? null : params.userId],
  );
  if (existing.rows.length) {
    await q.query(
      `UPDATE agent_memory SET value = $2, importance = $3, embedding = $4::vector, updated_at = now() WHERE id = $1`,
      [existing.rows[0]!.id, params.value, params.importance ?? 2, toVectorLiteral(vector)],
    );
    return { id: existing.rows[0]!.id };
  }
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO agent_memory (org_id, agent_id, user_id, scope, key, value, importance, embedding)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector) RETURNING id`,
    [
      params.orgId,
      params.agentId,
      scope === 'organization' ? null : params.userId,
      scope,
      params.key.slice(0, 200),
      params.value,
      params.importance ?? 2,
      toVectorLiteral(vector),
    ],
  );
  return { id: rows[0]!.id };
}

export async function searchMemory(
  orgId: string,
  params: { agentId: string; userId: string | null; query: string; scope?: 'user' | 'organization' | 'all'; limit?: number },
): Promise<MemoryHit[]> {
  const { vector } = await embedOne(orgId, params.query);
  const limit = Math.min(Math.max(params.limit ?? 6, 1), 20);
  return withTenant({ orgId }, async (q) => {
    const scopeFilter =
      params.scope === 'organization'
        ? `AND scope = 'organization'`
        : params.scope === 'user'
          ? `AND scope = 'user' AND user_id = $4`
          : `AND (scope = 'organization' OR user_id = $4)`;
    const values: unknown[] = [toVectorLiteral(vector), params.agentId, limit];
    if (scopeFilter.includes('$4')) values.push(params.userId);
    const { rows } = await q.query<MemoryHit>(
      `SELECT id, key, value, scope, importance, 1 - (embedding <=> $1::vector) AS score
       FROM agent_memory
       WHERE agent_id = $2 AND embedding IS NOT NULL ${scopeFilter}
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      values,
    );
    return rows;
  });
}

export async function listMemory(orgId: string, agentId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT id, key, value, scope, importance, created_at, updated_at FROM agent_memory
       WHERE agent_id = $1 ORDER BY updated_at DESC LIMIT 200`,
      [agentId],
    );
    return rows;
  });
}

export async function deleteMemory(orgId: string, agentId: string, memoryId: string) {
  return withTenant({ orgId }, async (q) => {
    await q.query('DELETE FROM agent_memory WHERE id = $1 AND agent_id = $2', [memoryId, agentId]);
  });
}

/** Pulls the most relevant long-term memories to inject before a reply. */
export async function memoryContext(
  orgId: string,
  params: { agentId: string; userId: string | null; query: string; mode: string },
): Promise<string> {
  if (params.mode !== 'long_term' && params.mode !== 'organization') return '';
  try {
    const hits = await searchMemory(orgId, {
      agentId: params.agentId,
      userId: params.userId,
      query: params.query,
      scope: params.mode === 'organization' ? 'organization' : 'all',
      limit: 5,
    });
    const useful = hits.filter((hit) => hit.score > 0.12);
    if (!useful.length) return '';
    return useful.map((hit) => `- ${hit.key}: ${hit.value}`).join('\n');
  } catch {
    return '';
  }
}
