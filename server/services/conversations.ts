import { withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { emitEvent } from './webhooks.js';

export interface ConversationListOptions {
  agentId?: string | null;
  channel?: string | null;
  search?: string | null;
  limit?: number;
  offset?: number;
}

export async function listConversations(orgId: string, options: ConversationListOptions = {}) {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'c.org_id = $1';
    if (options.agentId) {
      params.push(options.agentId);
      where += ` AND c.agent_id = $${params.length}`;
    }
    if (options.channel) {
      params.push(options.channel);
      where += ` AND c.channel = $${params.length}`;
    }
    if (options.search) {
      params.push(`%${options.search}%`);
      where += ` AND (c.title ILIKE $${params.length} OR EXISTS (
        SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content ILIKE $${params.length}
      ))`;
    }
    params.push(limit, offset);
    const { rows } = await q.query(
      `SELECT c.id, c.agent_id, c.channel, c.title, c.status, c.last_message_at, c.created_at,
              a.name AS agent_name, a.avatar_color,
              (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count,
              (SELECT m.content FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user'
               ORDER BY m.created_at ASC LIMIT 1) AS first_user_message
       FROM conversations c JOIN agents a ON a.id = c.agent_id
       WHERE ${where}
       ORDER BY c.last_message_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const total = await q.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM conversations c WHERE ${where}`,
      params.slice(0, params.length - 2),
    );
    return {
      conversations: rows.map((row: any) => ({
        id: row.id,
        agentId: row.agent_id,
        agentName: row.agent_name,
        avatarColor: row.avatar_color,
        channel: row.channel,
        title: row.title ?? row.first_user_message ?? 'New conversation',
        status: row.status,
        messageCount: row.message_count,
        lastMessageAt: row.last_message_at,
        createdAt: row.created_at,
      })),
      total: total.rows[0]?.count ?? 0,
    };
  });
}

export async function createConversation(
  orgId: string,
  input: {
    agentId: string;
    userId?: string | null;
    channel?: string;
    title?: string | null;
    externalRef?: string | null;
    /** Set for conversations created through the application runtime API. */
    applicationId?: string | null;
  },
) {
  const conversationId = await withTenant({ orgId }, async (q) => {
    const agent = await q.query('SELECT id, status FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [
      input.agentId,
      orgId,
    ]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    if (input.applicationId) {
      const assigned = await q.query(
        'SELECT 1 FROM client_application_agents WHERE application_id = $1 AND agent_id = $2 AND org_id = $3',
        [input.applicationId, input.agentId, orgId],
      );
      if (!assigned.rows.length) throw ApiError.notFound('Agent not found for this application');
    }
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO conversations (org_id, agent_id, user_id, channel, title, external_ref, application_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        orgId,
        input.agentId,
        input.userId ?? null,
        input.channel ?? 'web',
        input.title ?? null,
        input.externalRef ?? null,
        input.applicationId ?? null,
      ],
    );
    if (!rows.length) throw ApiError.conflict('Could not create this conversation');
    return rows[0]!.id;
  });

  // Emitted only after the row is committed, so subscribers never receive an
  // event for a conversation that does not exist.
  await emitEvent(orgId, 'conversation.created', {
    conversationId,
    agentId: input.agentId,
    channel: input.channel ?? 'web',
    title: input.title ?? null,
    userId: input.userId ?? null,
  });
  return conversationId;
}

export async function getConversation(orgId: string, conversationId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.*, a.name AS agent_name, a.avatar_color, a.status AS agent_status, a.voice_provider_id
       FROM conversations c JOIN agents a ON a.id = c.agent_id
       WHERE c.id = $1 AND c.org_id = $2`,
      [conversationId, orgId],
    );
    const conversation = rows[0];
    if (!conversation) throw ApiError.notFound('Conversation not found');
    const messages = await q.query<any>(
      `SELECT id, role, content, tool_calls, tool_call_id, tool_name, tokens_in, tokens_out, model, provider,
              latency_ms, status, error, metadata, created_at
       FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT 500`,
      [conversationId],
    );
    const approvals = await q.query<any>(
      `SELECT id, tool_key, arguments, status, created_at FROM tool_executions
       WHERE conversation_id = $1 AND status = 'pending_approval'`,
      [conversationId],
    );
    return {
      conversation: {
        id: conversation.id,
        agentId: conversation.agent_id,
        agentName: conversation.agent_name,
        avatarColor: conversation.avatar_color,
        channel: conversation.channel,
        title: conversation.title,
        status: conversation.status,
        hasVoice: Boolean(conversation.voice_provider_id),
        lastMessageAt: conversation.last_message_at,
        createdAt: conversation.created_at,
      },
      messages: messages.rows.map((row) => ({
        id: row.id,
        role: row.role,
        content: row.content,
        toolCalls: row.tool_calls,
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        tokensIn: row.tokens_in,
        tokensOut: row.tokens_out,
        model: row.model,
        provider: row.provider,
        latencyMs: row.latency_ms,
        status: row.status,
        error: row.error,
        createdAt: row.created_at,
      })),
      pendingApprovals: approvals.rows,
    };
  });
}

export async function renameConversation(orgId: string, conversationId: string, title: string) {
  return withTenant({ orgId }, async (q) => {
    const { rowCount } = await q.query(
      'UPDATE conversations SET title = $2 WHERE id = $1 AND org_id = $3',
      [conversationId, title.slice(0, 200), orgId],
    );
    if (!rowCount) throw ApiError.notFound('Conversation not found');
  });
}

export async function setConversationStatus(orgId: string, conversationId: string, status: 'active' | 'archived') {
  return withTenant({ orgId }, async (q) => {
    await q.query('UPDATE conversations SET status = $2 WHERE id = $1 AND org_id = $3', [conversationId, status, orgId]);
  });
}

export async function deleteConversation(orgId: string, conversationId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM conversations WHERE id = $1 AND org_id = $2', [conversationId, orgId]);
    if (!rowCount) throw ApiError.notFound('Conversation not found');
  });
}

/** Finds or creates the conversation that belongs to an external channel user. */
export async function resolveExternalConversation(
  orgId: string,
  agentId: string,
  channel: 'telegram' | 'api' | 'widget' | 'link' | 'whatsapp' | 'workflow',
  externalRef: string,
  title?: string,
): Promise<string> {
  return withTenant({ orgId }, async (q) => {
    const existing = await q.query<{ id: string }>(
      'SELECT id FROM conversations WHERE agent_id = $1 AND external_ref = $2',
      [agentId, externalRef],
    );
    if (existing.rows.length) {
      await q.query('UPDATE conversations SET last_message_at = now() WHERE id = $1', [existing.rows[0]!.id]);
      return existing.rows[0]!.id;
    }
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO conversations (org_id, agent_id, channel, external_ref, title)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [orgId, agentId, channel, externalRef, title ?? null],
    );
    return rows[0]!.id;
  });
}

export async function conversationStats(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT
         (SELECT COUNT(*)::int FROM conversations WHERE org_id = $1) AS total,
         (SELECT COUNT(*)::int FROM conversations WHERE org_id = $1 AND created_at >= now() - interval '7 days') AS last_7_days,
         (SELECT COUNT(*)::int FROM messages WHERE org_id = $1 AND role = 'user') AS user_messages,
         (SELECT COUNT(*)::int FROM messages WHERE org_id = $1 AND role = 'assistant' AND status = 'error') AS failed_replies`,
      [orgId],
    );
    return rows[0]!;
  });
}
