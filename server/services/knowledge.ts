import { config } from '../config.js';
import { dbOne, withTenant, type Q } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { storageFor, storageKey } from '../lib/storage.js';
import { safeFetch } from '../lib/ssrf.js';
import { toVectorLiteral } from './embeddings.js';
import { embedTexts } from './embeddings.js';
import { enqueue, registerHandler } from './jobs.js';
import { recordUsage } from './usage.js';
import { logger } from '../lib/logger.js';

const SUPPORTED_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/msword': 'docx',
  'text/plain': 'text',
  'text/markdown': 'text',
  'text/csv': 'csv',
  'application/json': 'text',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-excel': 'xlsx',
};

export function detectFileKind(name: string, mime: string): string {
  if (SUPPORTED_TYPES[mime]) return SUPPORTED_TYPES[mime]!;
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  if (['pdf'].includes(extension)) return 'pdf';
  if (['docx', 'doc'].includes(extension)) return 'docx';
  if (['xlsx', 'xls'].includes(extension)) return 'xlsx';
  if (['csv', 'tsv'].includes(extension)) return 'csv';
  if (['txt', 'md', 'markdown', 'json', 'log', 'yaml', 'yml'].includes(extension)) return 'text';
  throw ApiError.badRequest(`Unsupported file type: ${name}. Upload PDF, DOCX, XLSX, CSV, MD or TXT.`);
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export async function extractText(buffer: Buffer, kind: string, name: string): Promise<string> {
  if (kind === 'pdf') {
    const { extractText: extractPdf, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { text } = await extractPdf(pdf, { mergePages: true });
    return Array.isArray(text) ? text.join('\n') : text;
  }
  if (kind === 'docx') {
    const mammoth = (await import('mammoth')).default;
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }
  if (kind === 'xlsx') {
    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as any);
    const lines: string[] = [];
    workbook.eachSheet((sheet) => {
      lines.push(`# Sheet: ${sheet.name}`);
      sheet.eachRow((row) => {
        const values = (row.values as any[]).slice(1).map((value) => {
          if (value === null || value === undefined) return '';
          if (typeof value === 'object' && 'text' in (value as any)) return String((value as any).text);
          if (value instanceof Date) return value.toISOString().slice(0, 10);
          return String(value);
        });
        if (values.some((value) => value !== '')) lines.push(values.join(' | '));
      });
    });
    return lines.join('\n');
  }
  const text = buffer.toString('utf8');
  if (kind === 'csv') {
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.replace(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g, ' | ').replace(/"/g, ''))
      .join('\n');
  }
  void name;
  return text;
}

export function chunkText(text: string): string[] {
  const cleaned = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!cleaned) return [];
  const size = config.rag.chunkSize;
  const overlap = config.rag.chunkOverlap;
  const chunks: string[] = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(start + size, cleaned.length);
    if (end < cleaned.length) {
      const slice = cleaned.slice(start, end);
      const boundary = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('. '));
      if (boundary > size * 0.55) end = start + boundary + 1;
    }
    const chunk = cleaned.slice(start, end).trim();
    if (chunk.length > 24) chunks.push(chunk);
    if (end >= cleaned.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks.slice(0, 500);
}

export async function listSources(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT ks.id, ks.name, ks.description, ks.type, ks.status, ks.chunk_count, ks.size_bytes, ks.error,
              ks.metadata, ks.created_at, ks.updated_at,
              (SELECT COUNT(*)::int FROM documents d WHERE d.knowledge_source_id = ks.id) AS document_count,
              (SELECT COUNT(*)::int FROM agent_knowledge ak WHERE ak.knowledge_source_id = ks.id) AS agent_count
       FROM knowledge_sources ks WHERE ks.org_id = $1 ORDER BY ks.created_at DESC`,
      [orgId],
    );
    return rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      status: row.status,
      chunkCount: row.chunk_count,
      sizeBytes: Number(row.size_bytes),
      error: row.error,
      metadata: row.metadata,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      documentCount: row.document_count,
      agentCount: row.agent_count,
    }));
  });
}

export async function getSource(orgId: string, sourceId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM knowledge_sources WHERE id = $1 AND org_id = $2', [sourceId, orgId]);
    const source = rows[0];
    if (!source) throw ApiError.notFound('Knowledge source not found');
    const documents = await q.query(
      `SELECT id, name, mime_type, size_bytes, status, error, tokens, created_at FROM documents
       WHERE knowledge_source_id = $1 ORDER BY created_at`,
      [sourceId],
    );
    const sample = await q.query(
      `SELECT chunk_index, content FROM document_chunks WHERE knowledge_source_id = $1 ORDER BY chunk_index LIMIT 5`,
      [sourceId],
    );
    return {
      source: {
        id: source.id,
        name: source.name,
        description: source.description,
        type: source.type,
        status: source.status,
        chunkCount: source.chunk_count,
        sizeBytes: Number(source.size_bytes),
        error: source.error,
        metadata: source.metadata,
        createdAt: source.created_at,
      },
      documents: documents.rows,
      previewChunks: sample.rows,
    };
  });
}

async function createSource(
  orgId: string,
  userId: string | null,
  input: { name: string; type: 'document' | 'url' | 'text'; description?: string; applicationId?: string | null },
): Promise<string> {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO knowledge_sources (org_id, name, description, type, status, created_by, application_id)
       VALUES ($1,$2,$3,$4,'pending',$5,$6) RETURNING id`,
      [orgId, input.name.trim(), input.description ?? null, input.type, userId, input.applicationId ?? null],
    );
    return rows[0]!.id;
  });
}

export async function addTextSource(orgId: string, userId: string, input: { name: string; text: string; description?: string }) {
  if (!input.text?.trim()) throw ApiError.badRequest('Provide the text to index');
  if (input.text.length > 2_000_000) throw ApiError.badRequest('Text is too large — split it into smaller sources');
  const sourceId = await createSource(orgId, userId, { name: input.name || 'Text input', type: 'text', description: input.description });
  const buffer = Buffer.from(input.text, 'utf8');
  const key = storageKey(orgId, sourceId, `${input.name || 'text-input'}.txt`);
  await (await storageFor(orgId)).put(key, buffer, 'text/plain');
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `INSERT INTO documents (org_id, knowledge_source_id, name, mime_type, size_bytes, storage_key, status)
       VALUES ($1,$2,$3,'text/plain',$4,$5,'pending')`,
      [orgId, sourceId, `${input.name || 'Text input'}.txt`, buffer.length, key],
    );
    await q.query('UPDATE knowledge_sources SET size_bytes = $2 WHERE id = $1', [sourceId, buffer.length]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'knowledge.created', resourceType: 'knowledge_source', resourceId: sourceId });
  });
  await enqueue('knowledge.process', { orgId, sourceId, userId }, { orgId });
  return { id: sourceId };
}

export async function addUrlSource(orgId: string, userId: string, input: { name?: string; url: string }) {
  const url = input.url?.trim();
  if (!url) throw ApiError.badRequest('URL is required');
  const response = await safeFetch(url, { timeoutMs: 20000 });
  if (!response.ok) throw ApiError.badRequest(`The page returned HTTP ${response.status}`);
  const contentType = response.headers['content-type'] ?? '';
  if (!contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('application/json')) {
    throw ApiError.badRequest(`Unsupported content type: ${contentType || 'unknown'}`);
  }
  const text = contentType.includes('html') ? stripHtml(response.body) : response.body;
  if (text.length < 20) throw ApiError.badRequest('The page contained no readable text');

  const hostname = new URL(url).hostname;
  const sourceId = await createSource(orgId, userId, {
    name: input.name?.trim() || hostname,
    type: 'url',
    description: url,
  });
  const buffer = Buffer.from(text, 'utf8');
  const key = storageKey(orgId, sourceId, `${hostname}.txt`);
  await (await storageFor(orgId)).put(key, buffer, 'text/plain');
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `INSERT INTO documents (org_id, knowledge_source_id, name, mime_type, size_bytes, storage_key, source_url, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')`,
      [orgId, sourceId, `${hostname}.txt`, 'text/plain', buffer.length, key, url],
    );
    await q.query('UPDATE knowledge_sources SET size_bytes = $2, metadata = $3 WHERE id = $1', [
      sourceId,
      Buffer.byteLength(text),
      JSON.stringify({ url }),
    ]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'knowledge.created', resourceType: 'knowledge_source', resourceId: sourceId });
  });
  await enqueue('knowledge.process', { orgId, sourceId, userId }, { orgId });
  return { id: sourceId };
}

export async function addFileSource(
  orgId: string,
  userId: string | null,
  file: { originalname: string; mimetype: string; size: number; buffer: Buffer },
  description?: string,
  options: { applicationId?: string | null; agentId?: string | null } = {},
) {
  if (file.size > config.maxUploadBytes) {
    throw ApiError.badRequest(`Files must be smaller than ${Math.round(config.maxUploadBytes / 1024 / 1024)}MB`);
  }
  const kind = detectFileKind(file.originalname, file.mimetype);
  const sourceId = await createSource(orgId, userId, {
    name: file.originalname.replace(/\.[^.]+$/, ''),
    type: 'document',
    description,
    applicationId: options.applicationId ?? null,
  });
  const key = storageKey(orgId, sourceId, file.originalname);
  await (await storageFor(orgId)).put(key, file.buffer, file.mimetype);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `INSERT INTO documents (org_id, knowledge_source_id, name, mime_type, size_bytes, storage_key, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending')`,
      [orgId, sourceId, file.originalname, file.mimetype, file.size, key],
    );
    await q.query('UPDATE knowledge_sources SET size_bytes = $2, metadata = $3 WHERE id = $1', [
      sourceId,
      file.size,
      JSON.stringify({ kind, filename: file.originalname }),
    ]);
    if (options.agentId) {
      const agent = await q.query('SELECT 1 FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [options.agentId, orgId]);
      if (!agent.rows.length) throw ApiError.badRequest('One of the selected agents is not available in this workspace');
      await q.query(
        `INSERT INTO agent_knowledge (org_id, agent_id, knowledge_source_id) VALUES ($1,$2,$3)
         ON CONFLICT (agent_id, knowledge_source_id) DO NOTHING`,
        [orgId, options.agentId, sourceId],
      );
    }
    await recordUsage(q, { orgId, kind: 'storage_bytes', quantity: file.size, metadata: { sourceId, ...(options.applicationId ? { applicationId: options.applicationId } : {}) } });
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'knowledge.uploaded',
      resourceType: 'knowledge_source',
      resourceId: sourceId,
      metadata: options.applicationId ? { applicationId: options.applicationId, agentId: options.agentId ?? null, name: file.originalname } : undefined,
    });
  });
  await enqueue('knowledge.process', { orgId, sourceId, userId }, { orgId });
  return { id: sourceId, kind, storage: (await storageFor(orgId)).describe() };
}

export async function deleteSource(orgId: string, userId: string, sourceId: string) {
  const docs = await withTenant({ orgId }, async (q) =>
    (await q.query<{ storage_key: string | null }>('SELECT storage_key FROM documents WHERE knowledge_source_id = $1', [sourceId])).rows,
  );
  for (const doc of docs) {
    if (doc.storage_key) await (await storageFor(orgId)).delete(doc.storage_key).catch(() => {});
  }
  await withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM knowledge_sources WHERE id = $1 AND org_id = $2', [sourceId, orgId]);
    if (!rowCount) throw ApiError.notFound('Knowledge source not found');
    await recordAudit(q, { orgId, actorUserId: userId, action: 'knowledge.deleted', resourceType: 'knowledge_source', resourceId: sourceId });
  });
}

export async function reindexSource(orgId: string, userId: string, sourceId: string) {
  await withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query('SELECT id FROM knowledge_sources WHERE id = $1 AND org_id = $2', [sourceId, orgId]);
    if (!rows.length) throw ApiError.notFound('Knowledge source not found');
    await q.query(`DELETE FROM document_chunks WHERE knowledge_source_id = $1`, [sourceId]);
    await q.query(
      `UPDATE documents SET status = 'pending', error = NULL WHERE knowledge_source_id = $1;
       UPDATE knowledge_sources SET status = 'pending', chunk_count = 0, error = NULL, updated_at = now() WHERE id = $1`,
      [sourceId],
    );
  });
  await enqueue('knowledge.process', { orgId, sourceId, userId }, { orgId });
}

export async function setEmbeddingConfig(
  orgId: string,
  userId: string,
  input: { providerId: string | null; model?: string | null },
) {
  return withTenant({ orgId, userId }, async (q) => {
    const org = await q.query<{ settings: Record<string, any> }>('SELECT settings FROM organizations WHERE id = $1', [orgId]);
    const settings = org.rows[0]?.settings ?? {};
    if (input.providerId) {
      const exists = await q.query('SELECT 1 FROM ai_providers WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [
        input.providerId,
        orgId,
      ]);
      if (!exists.rows.length) throw ApiError.badRequest('Embedding provider not found');
      settings.embedding = { providerId: input.providerId, model: input.model || 'text-embedding-3-small' };
    } else {
      delete settings.embedding;
    }
    await q.query('UPDATE organizations SET settings = $2, updated_at = now() WHERE id = $1', [orgId, JSON.stringify(settings)]);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'knowledge.embedding_config_updated',
      metadata: settings.embedding ?? { mode: 'builtin' },
    });
    return settings.embedding ?? null;
  });
}

async function processDocument(
  orgId: string,
  sourceId: string,
  document: { id: string; name: string; mime_type: string | null; storage_key: string | null; metadata: any },
): Promise<{ chunks: number; embeddingTokens: number }> {
  const kind = detectFileKind(document.name, document.mime_type ?? '');
  if (!document.storage_key) throw new Error('Document has no stored content');

  await withTenant({ orgId }, async (q) => {
    await q.query(`UPDATE documents SET status = 'processing' WHERE id = $1`, [document.id]);
  });

  // Text extraction and embedding happen outside the transaction so a slow
  // provider never holds database locks.
  const buffer = await (await storageFor(orgId)).get(document.storage_key);
  const raw = await extractText(buffer, kind, document.name);
  const chunks = chunkText(raw);
  if (!chunks.length) throw new Error('No readable text could be extracted');

  const BATCH = 16;
  const embeddedBatches: { content: string; vector: number[]; source: string }[] = [];
  let embeddingTokens = 0;
  for (let index = 0; index < chunks.length; index += BATCH) {
    const batch = chunks.slice(index, index + BATCH);
    const embedded = await embedTexts(orgId, batch);
    embeddingTokens += embedded.tokens;
    batch.forEach((content, offset) => {
      embeddedBatches.push({ content, vector: embedded.vectors[offset] ?? [], source: embedded.source });
    });
  }

  await withTenant({ orgId }, async (q) => {
    for (let index = 0; index < embeddedBatches.length; index += 1) {
      const item = embeddedBatches[index]!;
      await q.query(
        `INSERT INTO document_chunks (org_id, document_id, knowledge_source_id, chunk_index, content, tokens, embedding, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7::vector,$8)`,
        [
          orgId,
          document.id,
          sourceId,
          index,
          item.content,
          Math.ceil(item.content.length / 4),
          toVectorLiteral(item.vector),
          JSON.stringify({ source: item.source }),
        ],
      );
    }
    await q.query(`UPDATE documents SET status = 'ready', tokens = $2, updated_at = now() WHERE id = $1`, [
      document.id,
      Math.ceil(raw.length / 4),
    ]);
  });
  return { chunks: chunks.length, embeddingTokens };
}

export async function processSource(orgId: string, sourceId: string, userId: string | null) {
  const documents = await withTenant({ orgId }, async (q) => {
    const source = await q.query('SELECT id FROM knowledge_sources WHERE id = $1 AND org_id = $2', [sourceId, orgId]);
    if (!source.rows.length) throw new Error('Knowledge source not found');
    await q.query(`UPDATE knowledge_sources SET status = 'processing', error = NULL, updated_at = now() WHERE id = $1`, [sourceId]);
    const docs = await q.query<any>(
      `SELECT id, name, mime_type, storage_key, metadata FROM documents WHERE knowledge_source_id = $1`,
      [sourceId],
    );
    return docs.rows;
  });

  let totalChunks = 0;
  let embeddingTokens = 0;
  let failure: string | null = null;

  for (const document of documents) {
    try {
      const result = await processDocument(orgId, sourceId, document);
      totalChunks += result.chunks;
      embeddingTokens += result.embeddingTokens;
    } catch (error) {
      failure = (error as Error).message;
      await withTenant({ orgId }, async (q) => {
        await q.query(`UPDATE documents SET status = 'error', error = $2 WHERE id = $1`, [document.id, failure]);
      });
      logger.warn('document processing failed', { orgId, sourceId, error: failure });
    }
  }

  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE knowledge_sources SET status = $2, chunk_count = $3, error = $4, updated_at = now() WHERE id = $1`,
      [sourceId, failure && totalChunks === 0 ? 'error' : 'ready', totalChunks, failure && totalChunks === 0 ? failure : null],
    );
    if (embeddingTokens) {
      await recordUsage(q, { orgId, kind: 'embedding_tokens', quantity: embeddingTokens, metadata: { sourceId } });
    }
  });
  return { chunks: totalChunks, embeddingTokens };
}

registerHandler('knowledge.process', async (payload) => {
  await processSource(String(payload.orgId), String(payload.sourceId), payload.userId ? String(payload.userId) : null);
});

registerHandler('knowledge.reindex', async (payload) => {
  await processSource(String(payload.orgId), String(payload.sourceId), payload.userId ? String(payload.userId) : null);
});

export async function embeddingStatus(orgId: string) {
  const org = await dbOne<{ settings: Record<string, any> }>('SELECT settings FROM organizations WHERE id = $1', [orgId]);
  const embedding = org?.settings?.embedding ?? null;
  if (!embedding) {
    try {
      const { tryResolveRuntimeProvider } = await import('./configuration.js');
      const runtime = await tryResolveRuntimeProvider(orgId, 'embeddings');
      if (runtime) {
        const model = runtime.config?.model ?? runtime.config?.embeddingModel ?? null;
        return {
          mode: 'provider',
          label: `${runtime.name} · ${model ?? 'configured model'}`,
          detail: 'Configured in Service configuration',
          providerId: runtime.id,
          model,
        };
      }
    } catch {
      /* fall back to built-in */
    }
    return { mode: 'builtin', label: 'Built-in lexical embeddings', providerId: null, model: null };
  }
  const provider = await dbOne<{ name: string }>('SELECT name FROM ai_providers WHERE id = $1', [embedding.providerId]);
  return {
    mode: 'provider',
    label: `${provider?.name ?? 'Provider'} · ${embedding.model}`,
    providerId: embedding.providerId,
    model: embedding.model,
  };
}
