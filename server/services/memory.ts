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

/** Generate a summary of a conversation for long-term memory retention. */
export async function generateConversationSummary(
  orgId: string,
  conversationId: string,
  agentId: string,
  userId: string | null,
): Promise<{ summary: string; messageCount: number; tokenCount: number }> {
  return withTenant({ orgId }, async (q) => {
    const { rows: messages } = await q.query<any>(
      `SELECT role, content, tokens_in, tokens_out, created_at FROM messages
       WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [conversationId],
    );
    const messageCount = messages.length;
    const tokenCount = messages.reduce(
      (sum: number, m: any) => sum + (m.tokens_in || 0) + (m.tokens_out || 0),
      0,
    );

    // Build a concise summary from the conversation messages
    const userMessages = messages
      .filter((m: any) => m.role === 'user')
      .map((m: any) => m.content?.slice(0, 200) ?? '')
      .filter(Boolean);
    const assistantMessages = messages
      .filter((m: any) => m.role === 'assistant')
      .map((m: any) => m.content?.slice(0, 200) ?? '')
      .filter(Boolean);

    const summaryParts: string[] = [];
    if (userMessages.length) {
      summaryParts.push(`User messages: ${userMessages.slice(0, 3).join('; ')}`);
    }
    if (assistantMessages.length) {
      summaryParts.push(`Assistant responses: ${assistantMessages.slice(0, 3).join('; ')}`);
    }
    const summary = summaryParts.join('\n').slice(0, 2000);

    // Upsert the summary
    await q.query(
      `INSERT INTO conversation_summaries (org_id, conversation_id, agent_id, user_id, summary, message_count, token_count, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (conversation_id) DO UPDATE
         SET summary = EXCLUDED.summary, message_count = EXCLUDED.message_count, token_count = EXCLUDED.token_count, updated_at = now()`,
      [orgId, conversationId, agentId, userId, summary, messageCount, tokenCount],
    );

    return { summary, messageCount, tokenCount };
  });
}

/** Manage memory retention: purge expired memories and enforce limits. */
export async function enforceMemoryRetention(
  orgId: string,
  agentId: string,
  config: { maxMemoryEntries?: number; retentionDays?: number } = {},
): Promise<{ purged: number; retained: number }> {
  const maxEntries = config.maxMemoryEntries ?? 100;
  const retentionDays = config.retentionDays ?? 90;

  return withTenant({ orgId }, async (q) => {
    // Purge memories older than retention days (except high importance ones)
    const { rowCount: purgedOld } = await q.query(
      `DELETE FROM agent_memory
       WHERE agent_id = $1 AND importance < 4 AND updated_at < now() - ($2 || ' days')::interval`,
      [agentId, String(retentionDays)],
    );

    // Enforce max entries by removing lowest importance, oldest entries
    const { rows: countRows } = await q.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM agent_memory WHERE agent_id = $1`,
      [agentId],
    );
    const count = countRows[0]?.count ?? 0;
    let purgedExcess = 0;
    if (count > maxEntries) {
      const toRemove = count - maxEntries;
      const { rowCount } = await q.query(
        `DELETE FROM agent_memory
         WHERE id IN (
           SELECT id FROM agent_memory
           WHERE agent_id = $1
           ORDER BY importance ASC, updated_at ASC
           LIMIT $2
         )`,
        [agentId, toRemove],
      );
      purgedExcess = rowCount;
    }

    const { rows: retainedRows } = await q.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM agent_memory WHERE agent_id = $1`,
      [agentId],
    );

    return { purged: purgedOld + purgedExcess, retained: retainedRows[0]?.count ?? 0 };
  });
}

/** Update memory access tracking when a memory is used. */
export async function recordMemoryAccess(orgId: string, memoryId: string) {
  return withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE agent_memory SET access_count = access_count + 1, accessed_at = now(), last_used_at = now() WHERE id = $1`,
      [memoryId],
    );
  });
}
