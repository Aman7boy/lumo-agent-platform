import { dbQuery, withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { randomToken } from '../lib/crypto.js';
import { safeFetch } from '../lib/ssrf.js';
import { enqueue, registerHandler } from './jobs.js';
import { runAgentTurn } from './chat.js';
import { createConversation } from './conversations.js';
import { executeTool } from './tool-engine.js';
import { logger } from '../lib/logger.js';

export type WorkflowStepType = 'agent' | 'tool' | 'condition' | 'delay' | 'notify' | 'http';

export interface WorkflowStepInput {
  type: WorkflowStepType;
  name: string;
  config: Record<string, any>;
}

export interface WorkflowInput {
  name: string;
  description?: string | null;
  triggerType: 'manual' | 'schedule' | 'webhook' | 'event';
  triggerConfig?: Record<string, any>;
  isEnabled?: boolean;
  steps: WorkflowStepInput[];
}

const VALID_STEP_TYPES: WorkflowStepType[] = ['agent', 'tool', 'condition', 'delay', 'notify', 'http'];

function template(value: any, context: Record<string, any>): any {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
      const resolved = path.split('.').reduce<any>((acc, key) => (acc == null ? undefined : acc[key]), context);
      if (resolved === undefined || resolved === null) return '';
      return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((item) => template(item, context));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, template(item, context)]));
  }
  return value;
}

function compare(left: any, operator: string, right: any): boolean {
  const leftNum = Number(left);
  const rightNum = Number(right);
  switch (operator) {
    case 'equals':
      return String(left ?? '') === String(right ?? '');
    case 'not_equals':
      return String(left ?? '') !== String(right ?? '');
    case 'contains':
      return String(left ?? '').toLowerCase().includes(String(right ?? '').toLowerCase());
    case 'greater_than':
      return Number.isFinite(leftNum) && Number.isFinite(rightNum) && leftNum > rightNum;
    case 'less_than':
      return Number.isFinite(leftNum) && Number.isFinite(rightNum) && leftNum < rightNum;
    case 'is_empty':
      return left === undefined || left === null || String(left).trim() === '';
    case 'is_not_empty':
      return !(left === undefined || left === null || String(left).trim() === '');
    default:
      return false;
  }
}

export async function listWorkflows(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query(
      `SELECT w.id, w.name, w.description, w.trigger_type, w.trigger_config, w.is_enabled, w.last_run_at,
              w.last_status, w.run_count, w.created_at,
              (SELECT COUNT(*)::int FROM workflow_steps s WHERE s.workflow_id = w.id) AS step_count,
              (SELECT COUNT(*)::int FROM workflow_executions e WHERE e.workflow_id = w.id) AS execution_count
       FROM workflows w WHERE w.org_id = $1 ORDER BY w.created_at DESC`,
      [orgId],
    );
    return rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      triggerType: row.trigger_type,
      triggerConfig: row.trigger_config,
      isEnabled: row.is_enabled,
      lastRunAt: row.last_run_at,
      lastStatus: row.last_status,
      runCount: row.run_count,
      stepCount: row.step_count,
      executionCount: row.execution_count,
      createdAt: row.created_at,
    }));
  });
}

export async function getWorkflow(orgId: string, workflowId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [workflowId, orgId]);
    const workflow = rows[0];
    if (!workflow) throw ApiError.notFound('Workflow not found');
    const steps = await q.query<any>('SELECT * FROM workflow_steps WHERE workflow_id = $1 ORDER BY position', [workflowId]);
    const executions = await q.query<any>(
      `SELECT id, status, trigger, input, output, log, error, started_at, finished_at
       FROM workflow_executions WHERE workflow_id = $1 ORDER BY started_at DESC LIMIT 20`,
      [workflowId],
    );
    return {
      workflow: {
        id: workflow.id,
        name: workflow.name,
        description: workflow.description,
        triggerType: workflow.trigger_type,
        triggerConfig: workflow.trigger_config,
        isEnabled: workflow.is_enabled,
        lastRunAt: workflow.last_run_at,
        lastStatus: workflow.last_status,
        runCount: workflow.run_count,
      },
      steps: steps.rows.map((row) => ({ id: row.id, type: row.type, name: row.name, config: row.config, position: row.position })),
      executions: executions.rows,
    };
  });
}

function validateSteps(steps: WorkflowStepInput[] | undefined) {
  if (steps === undefined) return;
  if (!Array.isArray(steps)) throw ApiError.badRequest('Steps must be an array');
  if (steps.length > 30) throw ApiError.badRequest('A workflow can contain at most 30 steps');
  for (const step of steps) {
    if (!VALID_STEP_TYPES.includes(step.type)) throw ApiError.badRequest(`Unknown step type: ${step.type}`);
    if (!step.name?.trim()) throw ApiError.badRequest('Every step needs a name');
  }
}

export async function createWorkflow(orgId: string, userId: string, input: WorkflowInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Workflow name is required');
  validateSteps(input.steps);
  if (!input.steps?.length) throw ApiError.badRequest('Add at least one step');
  const triggerConfig = { ...(input.triggerConfig ?? {}) };
  if (input.triggerType === 'webhook' && !triggerConfig.token) triggerConfig.token = randomToken(24);

  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO workflows (org_id, name, description, trigger_type, trigger_config, is_enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        orgId,
        input.name.trim(),
        input.description ?? null,
        input.triggerType,
        JSON.stringify(triggerConfig),
        input.isEnabled ?? false,
        userId,
      ],
    );
    const workflowId = rows[0]!.id;
    await insertSteps(q, orgId, workflowId, input.steps!);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'workflow.created',
      resourceType: 'workflow',
      resourceId: workflowId,
    });
    return { id: workflowId, triggerConfig };
  });
}

async function insertSteps(q: any, orgId: string, workflowId: string, steps: WorkflowStepInput[]) {
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    await q.query(
      `INSERT INTO workflow_steps (org_id, workflow_id, position, type, name, config)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [orgId, workflowId, index, step.type, step.name.trim(), JSON.stringify(step.config ?? {})],
    );
  }
}

export async function updateWorkflow(orgId: string, userId: string, workflowId: string, input: Partial<WorkflowInput>) {
  validateSteps(input.steps);
  return withTenant({ orgId, userId }, async (q) => {
    const existing = await q.query<any>('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [workflowId, orgId]);
    if (!existing.rows.length) throw ApiError.notFound('Workflow not found');
    const triggerConfig = input.triggerConfig
      ? { ...input.triggerConfig }
      : existing.rows[0].trigger_config;
    if (input.triggerType === 'webhook' && !triggerConfig.token) triggerConfig.token = existing.rows[0].trigger_config?.token ?? randomToken(24);

    await q.query(
      `UPDATE workflows SET name = COALESCE($2, name), description = COALESCE($3, description),
              trigger_type = COALESCE($4, trigger_type), trigger_config = $5, is_enabled = COALESCE($6, is_enabled),
              updated_at = now()
       WHERE id = $1`,
      [
        workflowId,
        input.name?.trim() || null,
        input.description ?? null,
        input.triggerType ?? null,
        JSON.stringify(triggerConfig),
        input.isEnabled ?? null,
      ],
    );
    if (input.steps) {
      await q.query('DELETE FROM workflow_steps WHERE workflow_id = $1', [workflowId]);
      await insertSteps(q, orgId, workflowId, input.steps);
    }
    await recordAudit(q, { orgId, actorUserId: userId, action: 'workflow.updated', resourceType: 'workflow', resourceId: workflowId });
  });
}

export async function deleteWorkflow(orgId: string, userId: string, workflowId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM workflows WHERE id = $1 AND org_id = $2', [workflowId, orgId]);
    if (!rowCount) throw ApiError.notFound('Workflow not found');
    await recordAudit(q, { orgId, actorUserId: userId, action: 'workflow.deleted', resourceType: 'workflow', resourceId: workflowId });
  });
}

export interface WorkflowRunResult {
  executionId: string;
  status: 'success' | 'failed';
  output?: unknown;
  error?: string;
}

export async function runWorkflow(
  orgId: string,
  workflowId: string,
  trigger: string,
  input: Record<string, any>,
  options: { retryOf?: string | null } = {},
): Promise<WorkflowRunResult> {
  const loaded = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [workflowId, orgId]);
    if (!rows.length) throw ApiError.notFound('Workflow not found');
    const steps = await q.query<any>('SELECT * FROM workflow_steps WHERE workflow_id = $1 ORDER BY position', [workflowId]);
    const execution = await q.query<{ id: string }>(
      `INSERT INTO workflow_executions (org_id, workflow_id, status, trigger, input, retry_of)
       VALUES ($1,$2,'running',$3,$4,$5) RETURNING id`,
      [orgId, workflowId, trigger, JSON.stringify(input), options.retryOf ?? null],
    );
    return { workflow: rows[0], steps: steps.rows, executionId: execution.rows[0]!.id };
  });

  const context: Record<string, any> = { input, steps: {} };
  const log: any[] = [];
  let failure: string | null = null;

  for (const step of loaded.steps) {
    const started = Date.now();
    try {
      if (step.type === 'delay') {
        const seconds = Math.min(Math.max(Number(step.config?.seconds ?? 1), 0), 30);
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        log.push({ step: step.name, type: step.type, status: 'ok', detail: `waited ${seconds}s`, ms: Date.now() - started });
        continue;
      }
      if (step.type === 'condition') {
        const fieldPath = String(step.config?.field ?? '');
        const left = fieldPath.split('.').reduce<any>((acc, key) => (acc == null ? undefined : acc[key]), context);
        const passed = compare(left, String(step.config?.operator ?? 'equals'), template(step.config?.value, context));
        log.push({
          step: step.name,
          type: step.type,
          status: passed ? 'ok' : 'skipped',
          detail: passed ? 'condition matched' : 'condition did not match — workflow stopped',
          ms: Date.now() - started,
        });
        if (!passed) {
          await finaliseExecution(orgId, loaded.executionId, loaded.workflow.id, 'success', log, context, null);
          return { executionId: loaded.executionId, status: 'success', output: context };
        }
        continue;
      }
      if (step.type === 'agent') {
        const agentId = String(step.config?.agentId ?? '');
        if (!agentId) throw new Error('No agent selected for this step');
        const prompt = String(template(step.config?.prompt ?? '', context)) || 'Continue the workflow.';
        const conversationId = await createConversation(orgId, {
          agentId,
          channel: 'workflow',
          title: `${loaded.workflow.name} · ${step.name}`,
        });
        const { text } = await runAgentTurn({
          orgId,
          agentId,
          conversationId,
          userId: null,
          channel: 'workflow',
          userMessage: prompt,
        });
        context.steps[step.name] = { text, conversationId };
        log.push({ step: step.name, type: step.type, status: 'ok', detail: text.slice(0, 500), ms: Date.now() - started });
        continue;
      }
      if (step.type === 'tool') {
        const toolId = String(step.config?.toolId ?? '');
        const tool = await withTenant({ orgId }, async (q) => {
          const { rows } = await q.query<any>('SELECT * FROM tools WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)', [toolId, orgId]);
          return rows[0] ?? null;
        });
        if (!tool) throw new Error('Tool not found');
        const requiresApproval = Boolean(tool.requires_approval);
        if (requiresApproval) throw new Error('This tool requires human approval and cannot run inside an automation');
        const result = await executeTool(
          {
            toolId: tool.id,
            key: tool.key,
            name: tool.name,
            description: tool.description,
            kind: tool.kind,
            schema: tool.schema,
            config: tool.config,
            requiresApproval,
          },
          template(step.config?.arguments ?? {}, context),
          { orgId, agentId: null, userId: null, conversationId: null, permissions: { allowTools: true, requireApprovalForSensitive: false } },
          { approved: true },
        );
        if (result.status !== 'success') throw new Error(result.error ?? 'Tool execution failed');
        context.steps[step.name] = result.result;
        log.push({ step: step.name, type: step.type, status: 'ok', detail: JSON.stringify(result.result).slice(0, 400), ms: Date.now() - started });
        continue;
      }
      if (step.type === 'notify') {
        const title = String(template(step.config?.title ?? 'Workflow notification', context));
        const body = String(template(step.config?.body ?? '', context));
        await withTenant({ orgId }, async (q) => {
          await q.query(
            `INSERT INTO notifications (org_id, type, title, body, link) VALUES ($1,'workflow',$2,$3,$4)`,
            [orgId, title.slice(0, 200), body, `/app/automations`],
          );
        });
        context.steps[step.name] = { notified: true };
        log.push({ step: step.name, type: step.type, status: 'ok', detail: title, ms: Date.now() - started });
        continue;
      }
      if (step.type === 'http') {
        const url = String(template(step.config?.url ?? '', context));
        if (!url.startsWith('http')) throw new Error('HTTP step needs a URL');
        const response = await safeFetch(url, {
          method: String(step.config?.method ?? 'GET').toUpperCase(),
          headers: (step.config?.headers ?? {}) as Record<string, string>,
          body: step.config?.body ? JSON.stringify(template(step.config.body, context)) : undefined,
          timeoutMs: 20000,
        });
        context.steps[step.name] = { status: response.status, body: response.body.slice(0, 4000) };
        log.push({ step: step.name, type: step.type, status: response.ok ? 'ok' : 'error', detail: `HTTP ${response.status}`, ms: Date.now() - started });
        if (!response.ok) throw new Error(`HTTP step returned ${response.status}`);
        continue;
      }
      throw new Error(`Unsupported step type ${step.type}`);
    } catch (error) {
      failure = `${step.name}: ${(error as Error).message}`;
      log.push({ step: step.name, type: step.type, status: 'error', detail: failure, ms: Date.now() - started });
      break;
    }
  }

  const status: 'success' | 'failed' = failure ? 'failed' : 'success';
  await finaliseExecution(orgId, loaded.executionId, loaded.workflow.id, status, log, context, failure);
  return { executionId: loaded.executionId, status, output: context, error: failure ?? undefined };
}

async function finaliseExecution(
  orgId: string,
  executionId: string,
  workflowId: string,
  status: 'success' | 'failed',
  log: any[],
  output: Record<string, any>,
  error: string | null,
) {
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE workflow_executions SET status = $2, log = $3, output = $4, error = $5, finished_at = now() WHERE id = $1`,
      [executionId, status, JSON.stringify(log), JSON.stringify(output), error],
    );
    await q.query(
      `UPDATE workflows SET last_run_at = now(), last_status = $2, run_count = run_count + 1 WHERE id = $1`,
      [workflowId, status],
    );
  });
}

registerHandler('workflow.run', async (payload) => {
  await runWorkflow(String(payload.orgId), String(payload.workflowId), String(payload.trigger ?? 'schedule'), payload.input ?? {});
});

export async function queueWorkflowRun(
  orgId: string,
  workflowId: string,
  trigger: string,
  input: Record<string, any>,
): Promise<string> {
  return enqueue('workflow.run', { orgId, workflowId, trigger, input }, { orgId, priority: 1 });
}

export async function listExecutions(orgId: string, workflowId?: string) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'e.org_id = $1';
    if (workflowId) {
      params.push(workflowId);
      where += ` AND e.workflow_id = $2`;
    }
    const { rows } = await q.query(
      `SELECT e.id, e.workflow_id, e.status, e.trigger, e.input, e.output, e.log, e.error, e.started_at, e.finished_at,
              w.name AS workflow_name
       FROM workflow_executions e JOIN workflows w ON w.id = e.workflow_id
       WHERE ${where} ORDER BY e.started_at DESC LIMIT 50`,
      params,
    );
    return rows;
  });
}

export async function retryExecution(orgId: string, userId: string, executionId: string) {
  const execution = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM workflow_executions WHERE id = $1 AND org_id = $2', [executionId, orgId]);
    return rows[0] ?? null;
  });
  if (!execution) throw ApiError.notFound('Execution not found');
  await queueWorkflowRun(orgId, execution.workflow_id, 'retry', execution.input ?? {});
  await withTenant({ orgId }, async (q) => {
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'workflow.retried',
      resourceType: 'workflow_execution',
      resourceId: executionId,
    });
  });
  return { queued: true };
}

export async function runDueSchedules(): Promise<number> {
  const { rows } = await dbQuery<any>(
    `SELECT id, org_id, trigger_config, last_run_at FROM workflows
     WHERE is_enabled AND trigger_type = 'schedule'`,
  );
  let queued = 0;
  for (const workflow of rows) {
    const intervalMinutes = Math.max(Number(workflow.trigger_config?.intervalMinutes ?? 60), 1);
    const last = workflow.last_run_at ? new Date(workflow.last_run_at).getTime() : 0;
    if (Date.now() - last < intervalMinutes * 60_000) continue;
    await dbQuery('UPDATE workflows SET last_run_at = now() WHERE id = $1', [workflow.id]);
    await enqueue(
      'workflow.run',
      { orgId: workflow.org_id, workflowId: workflow.id, trigger: 'schedule', input: { scheduledAt: new Date().toISOString() } },
      { orgId: workflow.org_id, priority: 0 },
    );
    queued += 1;
  }
  if (queued) logger.info('scheduled workflows queued', { count: queued });
  return queued;
}

export async function findWorkflowByWebhookToken(token: string) {
  const { rows } = await dbQuery<any>(
    `SELECT id, org_id, name, is_enabled FROM workflows
     WHERE trigger_type = 'webhook' AND trigger_config->>'token' = $1`,
    [token],
  );
  return rows[0] ?? null;
}
