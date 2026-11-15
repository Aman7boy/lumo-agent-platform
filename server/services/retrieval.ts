import { dbOne, withTenant } from '../db/index.js';
import { embedOne, toVectorLiteral } from './embeddings.js';
import { config } from '../config.js';

export interface KnowledgeHit {
  chunkId: string;
  documentId: string;
  documentName: string;
  sourceId: string;
  sourceName: string;
  content: string;
  score: number;
  chunkIndex: number;
}

/**
 * Vector search over the knowledge that is attached to one agent.
 * Runs inside a tenant transaction, so RLS also scopes the rows to the org.
 */
export async function searchKnowledge(
  orgId: string,
  params: { agentId?: string | null; query: string; limit?: number; sourceIds?: string[] },
): Promise<KnowledgeHit[]> {
  const limit = Math.min(Math.max(params.limit ?? config.rag.topK, 1), 20);
  const trimmed = params.query.trim();
  if (!trimmed) return [];
  const { vector } = await embedOne(orgId, trimmed);
  const literal = toVectorLiteral(vector);

  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.id AS chunk_id, c.document_id, c.chunk_index, c.content,
              d.name AS document_name, ks.id AS source_id, ks.name AS source_name,
              1 - (c.embedding <=> $1::vector) AS score
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN knowledge_sources ks ON ks.id = c.knowledge_source_id
       WHERE c.embedding IS NOT NULL
         AND (
           $2::uuid IS NULL
           OR c.knowledge_source_id IN (SELECT knowledge_source_id FROM agent_knowledge WHERE agent_id = $2::uuid)
         )
         AND ($4::uuid[] IS NULL OR c.knowledge_source_id = ANY($4::uuid[]))
       ORDER BY c.embedding <=> $1::vector
       LIMIT $3`,
      [literal, params.agentId ?? null, limit, params.sourceIds?.length ? params.sourceIds : null],
    );

    if (rows.length) {
      return rows.map((row) => ({
        chunkId: row.chunk_id,
        documentId: row.document_id,
        documentName: row.document_name,
        sourceId: row.source_id,
        sourceName: row.source_name,
        content: row.content,
        chunkIndex: row.chunk_index,
        score: Number(row.score),
      }));
    }

    // Lexical fallback keeps search useful before embeddings are processed.
    const fallback = await q.query<any>(
      `SELECT c.id AS chunk_id, c.document_id, c.chunk_index, c.content,
              d.name AS document_name, ks.id AS source_id, ks.name AS source_name
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       JOIN knowledge_sources ks ON ks.id = c.knowledge_source_id
       WHERE c.content ILIKE $1
         AND ($2::uuid IS NULL OR c.knowledge_source_id IN (SELECT knowledge_source_id FROM agent_knowledge WHERE agent_id = $2::uuid))
       LIMIT $3`,
      [`%${trimmed.slice(0, 80)}%`, params.agentId ?? null, limit],
    );
    return fallback.rows.map((row) => ({
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentName: row.document_name,
      sourceId: row.source_id,
      sourceName: row.source_name,
      content: row.content,
      chunkIndex: row.chunk_index,
      score: 0,
    }));
  });
}

export function formatKnowledgeHits(hits: KnowledgeHit[]): string {
  if (!hits.length) return 'No relevant passages were found in the knowledge base.';
  return hits
    .map(
      (hit, index) =>
        `[${index + 1}] ${hit.sourceName} — ${hit.documentName} (chunk ${hit.chunkIndex + 1}, relevance ${(hit.score * 100).toFixed(0)}%)\n${hit.content}`,
    )
    .join('\n\n---\n\n');
}

export async function knowledgeStats(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const totals = await q.query<{ sources: number; chunks: number; bytes: string; ready: number; failed: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM knowledge_sources WHERE org_id = $1) AS sources,
         (SELECT COUNT(*)::int FROM document_chunks WHERE org_id = $1) AS chunks,
         (SELECT COALESCE(SUM(size_bytes), 0) FROM knowledge_sources WHERE org_id = $1) AS bytes,
         (SELECT COUNT(*)::int FROM knowledge_sources WHERE org_id = $1 AND status = 'ready') AS ready,
         (SELECT COUNT(*)::int FROM knowledge_sources WHERE org_id = $1 AND status = 'error') AS failed`,
      [orgId],
    );
    return totals.rows[0]!;
  });
}

export async function getOrgEmbeddingSetting(orgId: string) {
  const org = await dbOne<{ settings: Record<string, any> }>('SELECT settings FROM organizations WHERE id = $1', [orgId]);
  return org?.settings?.embedding ?? null;
}
