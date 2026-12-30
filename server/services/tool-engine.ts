import { withTenant } from '../db/index.js';
import { validateAgainstSchema } from '../lib/json-schema.js';
import { safeFetch } from '../lib/ssrf.js';
import { ApiError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { formatKnowledgeHits, searchKnowledge } from './retrieval.js';
import { saveMemory, searchMemory } from './memory.js';
import { executeIntegrationOperation } from './integrations.js';
import { assertOrgActive } from './org-status.js';
import { recordUsage } from './usage.js';

export interface RuntimeTool {
  toolId: string;
  key: string;
  name: string;
  description: string;
  kind: 'builtin' | 'http' | 'integration';
  schema: Record<string, any>;
  config: Record<string, any>;
  requiresApproval: boolean;
}

export interface ToolContext {
  orgId: string;
  agentId: string | null;
  userId: string | null;
  conversationId: string | null;
  permissions?: Record<string, any>;
}

export type ToolStatus = 'success' | 'error' | 'pending_approval' | 'denied' | 'timeout';

export interface ToolExecutionResult {
  status: ToolStatus;
  executionId: string;
  result?: unknown;
  error?: string;
  durationMs: number;
  requiresApproval?: boolean;
}

function templateValue(value: any, args: Record<string, any>): any {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
      const resolved = path.split('.').reduce<any>((acc, key) => (acc == null ? undefined : acc[key]), args);
      if (resolved === undefined || resolved === null) return '';
      return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((item) => templateValue(item, args));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, templateValue(item, args)]));
  }
  return value;
}


async function runHttpTool(tool: RuntimeTool, args: Record<string, any>): Promise<unknown> {
  const config = tool.config ?? {};
  const method = String(config.method ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
    throw ApiError.badRequest(`Unsupported HTTP method ${method}`);
  }
  const rawUrl = templateValue(String(config.url ?? ''), args);
  if (!rawUrl.startsWith('http')) throw ApiError.badRequest('This tool has no valid URL configured');
  const url = new URL(rawUrl);
  for (const [key, value] of Object.entries(config.query ?? {})) {
    url.searchParams.set(key, String(templateValue(value, args)));
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    const rendered = String(templateValue(value, args));
    if (rendered) headers[key] = rendered;
  }
  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const payload = config.body !== undefined ? templateValue(config.body, args) : args;
    body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
  }

  const execute = () =>
    safeFetch(url.toString(), {
      method,
      headers,
      body,
      timeoutMs: Number(config.timeoutMs ?? 20000),
    });

  let response;
  try {
    response = await execute();
  } catch (error) {
    // Single retry for transient network failures.
    logger.warn('tool http request failed, retrying once', { tool: tool.key, error: (error as Error).message });
    response = await execute();
  }

  const contentType = response.headers['content-type'] ?? '';
  let parsed: unknown = response.body;
  if (contentType.includes('application/json')) {
    try {
      parsed = JSON.parse(response.body);
    } catch {
      parsed = response.body;
    }
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: `API returned HTTP ${response.status}`,
      response: typeof parsed === 'string' ? parsed.slice(0, 2000) : parsed,
    };
  }
  return { ok: true, status: response.status, data: parsed };
}

export async function runBuiltin(tool: RuntimeTool, ctx: ToolContext, args: Record<string, any>): Promise<unknown> {
  if (tool.key.startsWith('browser_')) {
    const { runAgentBrowserAction, scrapeUrls } = await import('./browser.js');
    const action = tool.key.slice('browser_'.length);
    if (action === 'scrape_url') {
      return scrapeUrls(ctx.orgId, String(args.url ?? ''), {
        maxPages: Number(args.maxPages ?? 1),
        selector: args.selector ? String(args.selector) : undefined,
      });
    }
    if (action === 'execute_workflow') {
      const { queueWorkflowRun } = await import('./workflows.js');
      const jobId = await queueWorkflowRun(ctx.orgId, String(args.workflowId ?? ''), 'agent', (args.input ?? {}) as Record<string, any>);
      return { queued: true, jobId, message: 'Workflow queued in the background worker. Poll browser_get_execution_status for the real result.' };
    }
    if (action === 'get_execution_status' || action === 'get_execution_result') {
      const { getExecutionDetail } = await import('./workflows.js');
      const { listArtifacts, listExtractedData } = await import('./browser.js');
      const executionId = String(args.executionId ?? '');
      const execution = await getExecutionDetail(ctx.orgId, executionId);
      if (action === 'get_execution_status') {
        return {
          executionId: execution.id,
          workflowId: execution.workflow_id,
          status: execution.status,
          trigger: execution.trigger,
          error: execution.error,
          startedAt: execution.started_at,
          finishedAt: execution.finished_at,
          currentLog: execution.log ?? [],
        };
      }
      const [artifacts, extracted] = await Promise.all([
        listArtifacts(ctx.orgId, executionId),
        listExtractedData(ctx.orgId, executionId),
      ]);
      return {
        executionId: execution.id,
        status: execution.status,
        output: execution.output ?? null,
        log: execution.log ?? [],
        error: execution.error,
        artifacts,
        extracted,
      };
    }
    if (action === 'cancel_execution') {
      const { cancelExecution } = await import('./workflows.js');
      return cancelExecution(ctx.orgId, ctx.userId ?? '', String(args.executionId ?? ''));
    }
    return runAgentBrowserAction(ctx.orgId, ctx.conversationId, action, args);
  }
  switch (tool.key) {
    case 'knowledge_search': {
      const hits = await searchKnowledge(ctx.orgId, {
        agentId: ctx.agentId,
        query: String(args.query ?? ''),
        limit: Number(args.limit ?? 6),
      });
      return { passages: hits.map((hit) => ({ source: hit.sourceName, document: hit.documentName, content: hit.content, score: Number(hit.score.toFixed(3)) })), formatted: formatKnowledgeHits(hits) };
    }
    case 'memory_save': {
      const saved = await withTenant({ orgId: ctx.orgId, userId: ctx.userId }, async (q) =>
        saveMemory(q, {
          orgId: ctx.orgId,
          agentId: ctx.agentId!,
          userId: ctx.userId,
          key: String(args.key ?? ''),
          value: String(args.value ?? ''),
          scope: args.scope === 'organization' ? 'organization' : 'user',
          importance: Math.min(Math.max(Number(args.importance ?? 2), 1), 5),
        }),
      );
      return { saved: true, memoryId: saved.id };
    }
    case 'memory_search': {
      const hits = await searchMemory(ctx.orgId, {
        agentId: ctx.agentId!,
        userId: ctx.userId,
        query: String(args.query ?? ''),
        scope: args.scope === 'organization' || args.scope === 'user' ? args.scope : 'all',
        limit: 8,
      });
      return { memories: hits.map((hit) => ({ key: hit.key, value: hit.value, scope: hit.scope })) };
    }
    case 'document_search': {
      const { documentSearchForAgent } = await import('./ocr/index.js');
      return documentSearchForAgent(ctx.orgId, {
        query: String(args.query ?? ''),
        language: args.language ? String(args.language) : undefined,
        limit: Number(args.limit ?? 10),
      });
    }
    case 'document_get_metadata': {
      const { getDocument } = await import('./ocr/index.js');
      const result = await getDocument(ctx.orgId, String(args.documentId ?? ''));
      return result.document;
    }
    case 'document_get_extracted_text': {
      const { documentTextForAgent } = await import('./ocr/index.js');
      return documentTextForAgent(ctx.orgId, String(args.documentId ?? ''), Number(args.maxChars ?? 12000));
    }
    case 'document_get_page_text': {
      const { getPage } = await import('./ocr/index.js');
      return getPage(ctx.orgId, String(args.documentId ?? ''), Number(args.pageNumber ?? 1));
    }
    case 'document_classify': {
      const { getDocument } = await import('./ocr/index.js');
      const result = await getDocument(ctx.orgId, String(args.documentId ?? ''));
      return {
        classification: result.document.classification,
        label: result.document.classificationLabel,
        confidence: result.document.classificationConfidence,
        evidence: result.extractions.find((item) => item.kind === 'classification')?.result ?? null,
      };
    }
    case 'document_extract_fields': {
      const { documentFieldsForAgent } = await import('./ocr/index.js');
      const requested = Array.isArray(args.fields) ? args.fields.map(String) : undefined;
      return documentFieldsForAgent(ctx.orgId, String(args.documentId ?? ''), requested);
    }
    case 'document_extract_tables': {
      const { getDocument } = await import('./ocr/index.js');
      const result = await getDocument(ctx.orgId, String(args.documentId ?? ''));
      return { tables: result.tables };
    }
    case 'document_summarize': {
      const { getDocument } = await import('./ocr/index.js');
      const result = await getDocument(ctx.orgId, String(args.documentId ?? ''));
      return { summary: result.summary, pages: result.document.pageCount, language: result.document.language };
    }
    case 'document_compare': {
      const { documentCompare } = await import('./ocr/index.js');
      return documentCompare(ctx.orgId, String(args.documentIdA ?? ''), String(args.documentIdB ?? ''));
    }
    case 'document_ask_question': {
      const { documentAsk } = await import('./ocr/index.js');
      return documentAsk(ctx.orgId, String(args.documentId ?? ''), String(args.question ?? ''));
    }
    case 'document_get_codes': {
      const { documentCodesForAgent } = await import('./ocr/index.js');
      return documentCodesForAgent(ctx.orgId, String(args.documentId ?? ''));
    }
    case 'qr_decode': {
      const { documentCodesForAgent } = await import('./ocr/index.js');
      return documentCodesForAgent(ctx.orgId, String(args.documentId ?? ''), 'qr');
    }
    case 'barcode_decode': {
      const { documentCodesForAgent } = await import('./ocr/index.js');
      return documentCodesForAgent(ctx.orgId, String(args.documentId ?? ''), 'linear');
    }
    case 'document_reprocess': {
      const { reprocessForAgent } = await import('./ocr/index.js');
      const languages = Array.isArray(args.languages) ? args.languages.map(String).filter((value): value is any => ['eng', 'amh', 'orm', 'tir'].includes(value)) : undefined;
      return reprocessForAgent(ctx.orgId, ctx.userId, String(args.documentId ?? ''), languages);
    }
    case 'ocr_extract_text': {
      const { extractText } = await import('./ocr/functions.js');
      return extractText({
        orgId: ctx.orgId,
        documentId: String(args.documentId ?? ''),
        languages: Array.isArray(args.languages) ? (args.languages.map(String) as any) : undefined,
        page: args.page ? Number(args.page) : undefined,
      });
    }
    case 'ocr_detect_language': {
      const { detectLanguageOf } = await import('./ocr/functions.js');
      return detectLanguageOf({
        orgId: ctx.orgId,
        documentId: args.documentId ? String(args.documentId) : undefined,
        text: args.text ? String(args.text) : undefined,
      });
    }
    case 'ocr_extract_multilingual_text': {
      const { extractMultilingualText } = await import('./ocr/functions.js');
      return extractMultilingualText({
        orgId: ctx.orgId,
        documentId: String(args.documentId ?? ''),
        languages: Array.isArray(args.languages) ? (args.languages.map(String) as any) : undefined,
        compareLanguages: Boolean(args.compareLanguages),
        maxPages: args.maxPages ? Number(args.maxPages) : undefined,
      });
    }
    case 'ocr_process_image': {
      const { processImage } = await import('./ocr/functions.js');
      return processImage({
        orgId: ctx.orgId,
        documentId: String(args.documentId ?? ''),
        languages: Array.isArray(args.languages) ? (args.languages.map(String) as any) : undefined,
      });
    }
    case 'ocr_process_pdf': {
      const { processPdf } = await import('./ocr/functions.js');
      return processPdf({
        orgId: ctx.orgId,
        documentId: String(args.documentId ?? ''),
        languages: Array.isArray(args.languages) ? (args.languages.map(String) as any) : undefined,
        maxPages: args.maxPages ? Number(args.maxPages) : undefined,
      });
    }
    case 'ocr_get_processing_status': {
      const { getProcessingStatus } = await import('./ocr/functions.js');
      return getProcessingStatus({ orgId: ctx.orgId, documentId: String(args.documentId ?? '') });
    }
    case 'current_time': {
      const timezone = typeof args.timezone === 'string' && args.timezone ? args.timezone : 'UTC';
      try {
        const formatted = new Intl.DateTimeFormat('en-GB', {
          timeZone: timezone,
          dateStyle: 'full',
          timeStyle: 'long',
        }).format(new Date());
        return { timezone, formatted, iso: new Date().toISOString() };
      } catch {
        return { timezone: 'UTC', formatted: new Date().toUTCString(), iso: new Date().toISOString() };
      }
    }
    default:
      throw ApiError.badRequest(`Unknown built-in tool: ${tool.key}`);
  }
}

export async function executeTool(
  tool: RuntimeTool,
  args: Record<string, any>,
  ctx: ToolContext,
  options: { approved?: boolean; continuation?: unknown } = {},
): Promise<ToolExecutionResult> {
  const started = Date.now();
  // A suspended workspace (including one scheduled for deletion) cannot run
  // tools on any surface: chat, public API, Telegram or workflows.
  await assertOrgActive(ctx.orgId);
  const validation = validateAgainstSchema(tool.schema, args ?? {});

  if (!validation.ok) {
    const execution = await withTenant({ orgId: ctx.orgId, userId: ctx.userId }, async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO tool_executions (org_id, agent_id, tool_id, tool_key, conversation_id, arguments, status, error, requires_approval, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,'error',$7,$8,now()) RETURNING id`,
        [
          ctx.orgId,
          ctx.agentId,
          tool.toolId,
          tool.key,
          ctx.conversationId,
          JSON.stringify(args ?? {}),
          `Invalid arguments: ${validation.errors.join('; ')}`,
          tool.requiresApproval,
        ],
      );
      return rows[0]!.id;
    });
    return {
      status: 'error',
      executionId: execution,
      error: `The tool call did not match its schema: ${validation.errors.join('; ')}`,
      durationMs: Date.now() - started,
    };
  }

  const permissionDenied = ctx.permissions?.allowTools === false;
  // Approval is driven by the resolved tool flag (agent override, else the
  // tool's own setting). New custom tools default to requiring approval, so a
  // model can never silently perform a sensitive action.
  const needsApproval = !options.approved && !permissionDenied && tool.requiresApproval;

  const executionId = await withTenant({ orgId: ctx.orgId, userId: ctx.userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO tool_executions (org_id, agent_id, tool_id, tool_key, conversation_id, arguments, status,
                                    requires_approval, continuation, approval_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $7 = 'pending_approval' THEN now() + interval '24 hours' ELSE NULL END) RETURNING id`,
      [
        ctx.orgId,
        ctx.agentId,
        tool.toolId,
        tool.key,
        ctx.conversationId,
        JSON.stringify(validation.value ?? args ?? {}),
        permissionDenied ? 'denied' : needsApproval ? 'pending_approval' : 'running',
        tool.requiresApproval || Boolean(needsApproval),
        options.continuation ? JSON.stringify(options.continuation) : null,
      ],
    );
    return rows[0]!.id;
  });

  if (permissionDenied) {
    return {
      status: 'denied',
      executionId,
      error: 'Tool execution is disabled in this agent’s permissions.',
      durationMs: Date.now() - started,
    };
  }
  if (needsApproval) {
    return {
      status: 'pending_approval',
      executionId,
      requiresApproval: true,
      durationMs: Date.now() - started,
    };
  }

  try {
    let result: unknown;
    if (tool.kind === 'builtin') {
      result = await runBuiltin(tool, ctx, validation.value);
    } else if (tool.kind === 'http') {
      result = await runHttpTool(tool, validation.value);
    } else if (tool.kind === 'integration') {
      result = await executeIntegrationOperation(ctx.orgId, tool.config as any, validation.value, ctx.agentId, ctx.userId);
    } else {
      throw ApiError.badRequest('Unsupported tool kind');
    }
    const durationMs = Date.now() - started;
    const serialised = JSON.stringify(result ?? null);
    const trimmed = serialised.length > 20000 ? JSON.parse(JSON.stringify({ truncated: true, preview: serialised.slice(0, 20000) })) : result;
    await withTenant({ orgId: ctx.orgId, userId: ctx.userId }, async (q) => {
      await q.query(
        `UPDATE tool_executions SET status = 'success', result = $2, duration_ms = $3, finished_at = now() WHERE id = $1`,
        [executionId, JSON.stringify(trimmed ?? null), durationMs],
      );
      await recordUsage(q, { orgId: ctx.orgId, agentId: ctx.agentId, kind: 'tool_execution', quantity: 1, metadata: { tool: tool.key } });
    });
    return { status: 'success', executionId, result: trimmed, durationMs };
  } catch (error) {
    const durationMs = Date.now() - started;
    const message = (error as Error).message;
    const status: ToolStatus = message.toLowerCase().includes('timed out') ? 'timeout' : 'error';
    await withTenant({ orgId: ctx.orgId, userId: ctx.userId }, async (q) => {
      await q.query(
        `UPDATE tool_executions SET status = $2, error = $3, duration_ms = $4, finished_at = now() WHERE id = $1`,
        [executionId, status, message.slice(0, 1000), durationMs],
      );
      await recordUsage(q, { orgId: ctx.orgId, agentId: ctx.agentId, kind: 'tool_execution', quantity: 1, metadata: { tool: tool.key, failed: true } });
    });
    return { status, executionId, error: message, durationMs };
  }
}

export function toolDefinitions(tools: RuntimeTool[]) {
  return tools.map((tool) => ({
    name: tool.key,
    description: tool.description,
    parameters: tool.schema && Object.keys(tool.schema).length ? tool.schema : { type: 'object', properties: {} },
  }));
}
