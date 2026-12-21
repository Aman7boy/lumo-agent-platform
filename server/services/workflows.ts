import { dbQuery, withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { randomToken } from '../lib/crypto.js';
import { safeFetch } from '../lib/ssrf.js';
import { enqueue, registerHandler, getJobProgress, cancelJob } from './jobs.js';
import { runAgentTurn } from './chat.js';
import { createConversation } from './conversations.js';
import { executeTool } from './tool-engine.js';
import { logger } from '../lib/logger.js';
import { runBrowserSteps, type BrowserStep } from './browser.js';
import { computeNextRun, validateScheduleConfig } from './schedule.js';
import { config } from '../config.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WorkflowStepType = 'agent' | 'tool' | 'condition' | 'delay' | 'notify' | 'http' | 'browser';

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

const VALID_STEP_TYPES: WorkflowStepType[] = ['agent', 'tool', 'condition', 'delay', 'notify', 'http', 'browser'];

export const BROWSER_ACTIONS = [
  'open_url', 'navigate', 'reload', 'go_back', 'go_forward', 'click', 'fill', 'type',
  'select_option', 'check', 'uncheck', 'press', 'hover', 'scroll', 'wait',
  'wait_for_selector', 'wait_for_navigation', 'wait_for_network_idle', 'submit',
  'assert_title', 'assert_text', 'get_title', 'get_url', 'is_visible', 'extract_text',
  'extract_html', 'extract_links', 'extract_tables', 'extract_products', 'extract_metadata',
  'extract_page', 'get_element_attributes', 'screenshot', 'download_file', 'upload_file',
  'new_page', 'evaluate_js',
] as const;

export function validateBrowserStepsConfig(steps: unknown): BrowserStep[] {
  if (!Array.isArray(steps) || !steps.length) throw ApiError.badRequest('A browser step needs at least one browser action');
  if (steps.length > 60) throw ApiError.badRequest('A browser step can contain at most 60 actions');
  return steps.map((raw: any, index: number) => {
    const action = String(raw?.action ?? '').trim();
    if (!(BROWSER_ACTIONS as readonly string[]).includes(action)) {
      throw ApiError.badRequest(`Browser action ${index + 1} is not supported: ${action || '(empty)'}`);
    }
    if ((action === 'open_url' || action === 'navigate') && !raw.url) {
      throw ApiError.badRequest(`Browser action ${index + 1} (${action}) needs a url`);
    }
    if (['click', 'fill', 'type', 'check', 'uncheck', 'hover', 'wait_for_selector', 'download_file', 'upload_file'].includes(action) && !raw.selector && !raw.text) {
      throw ApiError.badRequest(`Browser action ${index + 1} (${action}) needs a selector`);
    }
    return raw as BrowserStep;
  });
}

/** Browser actions that can send data, spend money or change external state. */
export const SENSITIVE_BROWSER_ACTIONS = ['submit'] as const;
const SENSITIVE_LABEL_PATTERN = /\b(send|publish|submit|pay|payment|purchase|buy|order|checkout|delete|remove|confirm|transfer|share|apply)\b/i;

/**
 * Detects actions that must wait for a human approval before they run. The
 * submit action always needs approval; clicks/types on buttons or links whose
 * label suggests an irreversible or externally visible action also need it;
 * a step can be marked explicitly with requiresApproval.
 */
export function sensitiveBrowserAction(step: BrowserStep): { action: string; reason: string } | null {
  const action = String(step.action ?? '').toLowerCase().replace(/-/g, '_');
  if ((SENSITIVE_BROWSER_ACTIONS as readonly string[]).includes(action)) {
    return { action, reason: 'Submitting a form can send data or complete an action on an external website.' };
  }
  if (step.requiresApproval === true) {
    return { action, reason: step.approvalReason?.trim() || 'This step is marked as requiring approval.' };
  }
  if (action === 'click' || action === 'submit' || action === 'press' || action === 'select_option') {
    const label = [step.selector, step.text, step.accessibleName, step.label, step.value].filter(Boolean).join(' ');
    const match = SENSITIVE_LABEL_PATTERN.exec(label);
    if (match) {
      return {
        action,
        reason: `The label "${label.slice(0, 80)}" suggests an irreversible or externally visible action ("${match[1]}").`,
      };
    }
  }
  return null;
}

function validateTrigger(triggerType: string, triggerConfig: Record<string, any> | null | undefined) {
  if (triggerType !== 'schedule') return;
  validateScheduleConfig((triggerConfig ?? {}) as any);
}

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
              w.last_status, w.run_count, w.next_run_at, w.created_at,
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
      nextRunAt: row.next_run_at,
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
        nextRunAt: workflow.next_run_at ?? null,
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
    if (step.type === 'browser') validateBrowserStepsConfig((step.config as any)?.steps ?? step.config?.actions);
  }
}

export async function createWorkflow(orgId: string, userId: string, input: WorkflowInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Workflow name is required');
  validateSteps(input.steps);
  if (!input.steps?.length) throw ApiError.badRequest('Add at least one step');
  const triggerConfig = { ...(input.triggerConfig ?? {}) };
  if (input.triggerType === 'webhook' && !triggerConfig.token) triggerConfig.token = randomToken(24);
  validateTrigger(input.triggerType, triggerConfig);
  const isEnabled = input.isEnabled ?? false;
  const nextRunAt = input.triggerType === 'schedule' && isEnabled ? computeNextRun(triggerConfig as any) : null;

  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO workflows (org_id, name, description, trigger_type, trigger_config, is_enabled, next_run_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [
        orgId,
        input.name.trim(),
        input.description ?? null,
        input.triggerType,
        JSON.stringify(triggerConfig),
        isEnabled,
        nextRunAt ? nextRunAt.toISOString() : null,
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
    return { id: workflowId, triggerConfig, nextRunAt: nextRunAt ? nextRunAt.toISOString() : null };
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
    const current = existing.rows[0];
    const triggerType = input.triggerType ?? current.trigger_type;
    const triggerConfig = input.triggerConfig
      ? { ...input.triggerConfig }
      : { ...(current.trigger_config ?? {}) };
    if (triggerType === 'webhook' && !triggerConfig.token) triggerConfig.token = current.trigger_config?.token ?? randomToken(24);
    validateTrigger(triggerType, triggerConfig);
    const isEnabled = input.isEnabled === undefined ? Boolean(current.is_enabled) : input.isEnabled;
    // Paused automations have no next run; re-enabling recomputes it.
    const nextRunAt = triggerType === 'schedule' && isEnabled ? computeNextRun(triggerConfig as any) : null;

    await q.query(
      `UPDATE workflows SET name = COALESCE($2, name), description = COALESCE($3, description),
              trigger_type = COALESCE($4, trigger_type), trigger_config = $5, is_enabled = COALESCE($6, is_enabled),
              next_run_at = $7, updated_at = now()
       WHERE id = $1`,
      [
        workflowId,
        input.name?.trim() || null,
        input.description ?? null,
        input.triggerType ?? null,
        JSON.stringify(triggerConfig),
        input.isEnabled ?? null,
        nextRunAt ? nextRunAt.toISOString() : null,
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
  status: 'success' | 'failed' | 'waiting_for_approval';
  output?: unknown;
  error?: string;
  approvalId?: string;
}

export async function runWorkflow(
  orgId: string,
  workflowId: string,
  trigger: string,
  input: Record<string, any>,
  options: {
    retryOf?: string | null;
    jobId?: string | null;
    userId?: string | null;
    resumeExecutionId?: string | null;
  } = {},
): Promise<WorkflowRunResult> {
  let loaded: {
    workflow: any;
    steps: any[];
    executionId: string;
    context: Record<string, any>;
    log: any[];
    startIndex: number;
    approvedStepId: string | null;
  };
  if (options.resumeExecutionId) {
    // Resuming a run that paused for a human approval: reuse the same
    // execution row, logs and outputs, and continue at the paused step.
    loaded = await withTenant({ orgId }, async (q) => {
      const executionRows = await q.query<any>('SELECT * FROM workflow_executions WHERE id = $1 AND org_id = $2', [options.resumeExecutionId, orgId]);
      const execution = executionRows.rows[0];
      if (!execution) throw ApiError.notFound('Execution not found');
      if (execution.status !== 'waiting_for_approval' && execution.status !== 'queued') {
        throw ApiError.conflict('This execution is not waiting for approval');
      }
      const workflowRows = await q.query<any>('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [execution.workflow_id, orgId]);
      const workflow = workflowRows.rows[0];
      if (!workflow) throw ApiError.notFound('Workflow not found');
      const steps = await q.query<any>('SELECT * FROM workflow_steps WHERE workflow_id = $1 ORDER BY position', [workflow.id]);
      const resume = execution.resume_state && typeof execution.resume_state === 'object' ? execution.resume_state : {};
      await q.query(
        `UPDATE workflow_executions SET status = 'running', resume_state = NULL, job_id = COALESCE($2, job_id) WHERE id = $1`,
        [execution.id, options.jobId ?? null],
      );
      return {
        workflow,
        steps: steps.rows,
        executionId: execution.id as string,
        context: resume.context && typeof resume.context === 'object' ? resume.context : { input: execution.input ?? input, steps: {} },
        log: Array.isArray(resume.log) ? resume.log : [],
        startIndex: Number(resume.nextStepPosition ?? 0),
        approvedStepId: resume.approvedStepId ?? null,
      };
    });
  } else {
    loaded = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query<any>('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [workflowId, orgId]);
      if (!rows.length) throw ApiError.notFound('Workflow not found');
      const steps = await q.query<any>('SELECT * FROM workflow_steps WHERE workflow_id = $1 ORDER BY position', [workflowId]);
      const execution = await q.query<{ id: string }>(
        `INSERT INTO workflow_executions (org_id, workflow_id, status, trigger, input, retry_of, job_id, user_id)
         VALUES ($1,$2,'running',$3,$4,$5,$6,$7) RETURNING id`,
        [orgId, workflowId, trigger, JSON.stringify(input), options.retryOf ?? null, options.jobId ?? null, options.userId ?? null],
      );
      return {
        workflow: rows[0],
        steps: steps.rows,
        executionId: execution.rows[0]!.id,
        context: { input, steps: {} },
        log: [],
        startIndex: 0,
        approvedStepId: null,
      };
    });
  }

  const context = loaded.context;
  const log = loaded.log;
  let failure: string | null = null;

  for (let stepIndex = loaded.startIndex; stepIndex < loaded.steps.length; stepIndex += 1) {
    const step = loaded.steps[stepIndex]!;
    const started = Date.now();
    try {
      if (options.jobId) {
        const progress = await getJobProgress(options.jobId).catch(() => null);
        if (progress?.cancelled) {
          await finaliseExecution(orgId, loaded.executionId, loaded.workflow.id, 'cancelled', log, context, 'Cancelled by user');
          return { executionId: loaded.executionId, status: 'failed', output: context, error: 'Cancelled by user' };
        }
      }
      if (step.type === 'browser') {
        const rawSteps = (step.config?.steps ?? step.config?.actions ?? []) as BrowserStep[];
        const rendered = template(rawSteps, context) as BrowserStep[];
        const browserSteps = validateBrowserStepsConfig(rendered);
        const accountId = typeof step.config?.sessionId === 'string' && UUID_RE.test(step.config.sessionId) ? step.config.sessionId : null;

        // Approval gate: sensitive actions pause the run before the browser
        // step starts. The approval row is bound to this execution and step.
        if (loaded.approvedStepId !== step.id) {
          const sensitive = browserSteps.map((item) => ({ step: item, hit: sensitiveBrowserAction(item) })).find((entry) => entry.hit);
          if (sensitive?.hit) {
            const hit = sensitive.hit;
            const approvalId = await withTenant({ orgId }, async (q) => {
              const inserted = await q.query<{ id: string }>(
                `INSERT INTO browser_approvals (org_id, workflow_id, execution_id, step_id, step_name, action, reason, requested_by, expires_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + ($9 || ' hours')::interval) RETURNING id`,
                [
                  orgId,
                  loaded.workflow.id,
                  loaded.executionId,
                  UUID_RE.test(String(step.id ?? '')) ? step.id : null,
                  step.name,
                  hit.action,
                  hit.reason,
                  options.userId && UUID_RE.test(options.userId) ? options.userId : null,
                  String(config.browser.approvalTtlHours),
                ],
              );
              const approvalId = inserted.rows[0]!.id;
              const waitingLog = [
                ...log,
                {
                  step: step.name,
                  type: 'browser',
                  status: 'waiting_for_approval',
                  detail: `Approval required before "${hit.action}": ${hit.reason}`,
                  ms: Date.now() - started,
                },
              ];
              await q.query(
                `UPDATE workflow_executions SET status = 'waiting_for_approval', log = $2, resume_state = $3,
                        browser_account_id = COALESCE($4, browser_account_id), agent_id = COALESCE($5, agent_id)
                 WHERE id = $1`,
                [
                  loaded.executionId,
                  JSON.stringify(waitingLog),
                  JSON.stringify({ context, log: waitingLog, nextStepPosition: stepIndex, approvedStepId: null }),
                  accountId,
                  typeof step.config?.agentId === 'string' && UUID_RE.test(step.config.agentId) ? step.config.agentId : null,
                ],
              );
              await q.query(
                `INSERT INTO notifications (org_id, type, title, body, link, created_at) VALUES ($1,'approval',$2,$3,$4, now())`,
                [
                  orgId,
                  `Approval required: ${loaded.workflow.name}`,
                  `Step "${step.name}" needs approval before running: ${hit.reason}`,
                  `/app/automations`,
                ],
              );
              return approvalId;
            });
            return { executionId: loaded.executionId, status: 'waiting_for_approval', approvalId, output: context };
          }
        }

        if (accountId) {
          await withTenant({ orgId }, async (q) => {
            await q.query('UPDATE workflow_executions SET browser_account_id = $2 WHERE id = $1', [loaded.executionId, accountId]);
          }).catch(() => {});
        }
        const result = await runBrowserSteps(browserSteps, {
          orgId,
          workflowId: loaded.workflow.id,
          executionId: loaded.executionId,
          userId: options.userId ?? null,
          websiteId: typeof step.config?.websiteId === 'string' && step.config.websiteId ? step.config.websiteId : browserSteps.find((item) => item.websiteId)?.websiteId ?? null,
          sessionRowId: typeof step.config?.sessionId === 'string' && step.config.sessionId ? step.config.sessionId : null,
          saveSessionRowId: step.config?.saveSession ? (typeof step.config?.sessionId === 'string' ? step.config.sessionId : null) : null,
          isCancelled: options.jobId
            ? async () => Boolean((await getJobProgress(options.jobId!).catch(() => null))?.cancelled)
            : undefined,
          onProgress: async (info) => {
            await withTenant({ orgId }, async (q) => {
              await q.query(
                `UPDATE workflow_executions SET log = $2 WHERE id = $1 AND status = 'running'`,
                [loaded.executionId, JSON.stringify([...log, { step: step.name, type: 'browser', status: 'running', detail: `${info.action} (${info.stepIndex + 1}/${info.totalSteps})`, ms: Date.now() - started }])],
              );
            }).catch(() => {});
          },
        });
        // The approval is consumed by this step; later sensitive steps ask again.
        loaded.approvedStepId = null;
        context.steps[step.name] = {
          engine: result.engine,
          status: result.status,
          outputs: result.outputs,
          steps: result.steps,
        };
        if (result.status !== 'success') {
          log.push({
            step: step.name,
            type: step.type,
            status: 'error',
            detail: result.error ?? `Browser step ended with status ${result.status}`,
            ms: Date.now() - started,
            engine: result.engine,
            browserSteps: result.steps,
            outputs: result.outputs,
          });
          throw new Error(`Browser step failed (${result.status}): ${result.error ?? 'unknown error'}`);
        }
        log.push({
          step: step.name,
          type: step.type,
          status: 'ok',
          detail: result.steps.map((s) => `${s.action}: ${s.detail}`).join(' | ').slice(0, 1200),
          ms: Date.now() - started,
          engine: result.engine,
          browserSteps: result.steps,
          outputs: result.outputs,
        });
        continue;
      }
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
            config: (() => { const { credentialId: _h, ...c } = (tool.config ?? {}) as Record<string, any>; return { ...c, integrationId: c.integrationId ?? tool.integration_id ?? undefined }; })(),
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
  status: 'success' | 'failed' | 'cancelled' | 'timed_out',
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

registerHandler('workflow.run', async (payload, job) => {
  const result = await runWorkflow(
    String(payload.orgId),
    String(payload.workflowId),
    String(payload.trigger ?? 'schedule'),
    payload.input ?? {},
    {
      jobId: job.id,
      userId: typeof payload.userId === 'string' ? payload.userId : null,
      resumeExecutionId: typeof payload.resumeExecutionId === 'string' ? payload.resumeExecutionId : null,
    },
  );
  if (result.status === 'failed' && result.error && /cancelled/i.test(result.error)) {
    // Surface cancellation to the job row without a retry loop.
    throw new Error(result.error);
  }
});

export async function queueWorkflowRun(
  orgId: string,
  workflowId: string,
  trigger: string,
  input: Record<string, any>,
  options: { userId?: string | null } = {},
): Promise<string> {
  return enqueue(
    'workflow.run',
    { orgId, workflowId, trigger, input, ...(options.userId ? { userId: options.userId } : {}) },
    { orgId, priority: 1 },
  );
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
      `SELECT e.id, e.workflow_id, e.status, e.trigger, e.input, e.output, e.log, e.error, e.started_at, e.finished_at, e.job_id,
              e.user_id, e.agent_id, e.browser_account_id, w.name AS workflow_name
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

/**
 * Queues every enabled scheduled workflow whose persisted next_run_at is due,
 * then stores the following run time (timezone aware). Legacy interval rows
 * without next_run_at are migrated on first sight.
 */
export async function runDueSchedules(): Promise<number> {
  const { rows } = await dbQuery<any>(
    `SELECT id, org_id, trigger_config, last_run_at, next_run_at FROM workflows
     WHERE is_enabled AND trigger_type = 'schedule'`,
  );
  const now = new Date();
  let queued = 0;
  for (const workflow of rows) {
    const cfg = workflow.trigger_config ?? {};
    let schedule: Record<string, any>;
    try {
      if (cfg.scheduleType) {
        schedule = cfg;
        validateScheduleConfig(schedule as any);
      } else {
        // Legacy workflows only stored intervalMinutes.
        schedule = { scheduleType: 'interval', intervalMinutes: Math.max(Number(cfg.intervalMinutes ?? 60), 1), timezone: cfg.timezone ?? 'UTC' };
        validateScheduleConfig(schedule as any);
      }
    } catch {
      continue;
    }
    let nextAt: Date | null;
    if (workflow.next_run_at) {
      nextAt = new Date(workflow.next_run_at);
    } else if (!cfg.scheduleType && !workflow.last_run_at) {
      // Legacy interval schedule that never ran: keep the old behaviour and
      // let it run on the first sweep.
      nextAt = now;
    } else {
      nextAt = computeNextRun(schedule as any, now);
      await dbQuery('UPDATE workflows SET next_run_at = $2 WHERE id = $1', [workflow.id, nextAt ? nextAt.toISOString() : null]).catch(() => {});
    }
    if (!nextAt || nextAt.getTime() > now.getTime()) continue;
    let following: Date | null = null;
    try {
      following = computeNextRun(schedule as any, now);
    } catch {
      following = new Date(now.getTime() + Math.max(Number(schedule.intervalMinutes ?? 60), 1) * 60_000);
    }
    await dbQuery('UPDATE workflows SET next_run_at = $2 WHERE id = $1', [workflow.id, following ? following.toISOString() : null]);
    await enqueue(
      'workflow.run',
      { orgId: workflow.org_id, workflowId: workflow.id, trigger: 'schedule', input: { scheduledAt: now.toISOString() } },
      { orgId: workflow.org_id, priority: 0 },
    );
    queued += 1;
  }
  if (queued) logger.info('scheduled workflows queued', { count: queued });
  return queued;
}

export async function cancelExecution(orgId: string, userId: string, executionId: string) {
  const execution = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM workflow_executions WHERE id = $1 AND org_id = $2', [executionId, orgId]);
    return rows[0] ?? null;
  });
  if (!execution) throw ApiError.notFound('Execution not found');
  if (!['running', 'queued', 'waiting_for_approval', 'waiting_for_user'].includes(execution.status)) {
    throw ApiError.conflict('This execution is no longer active');
  }
  if (execution.job_id) {
    await cancelJob(execution.job_id, orgId).catch(() => {});
  }
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE workflow_executions SET status = 'cancelled', error = 'Cancelled by user', finished_at = now()
       WHERE id = $1 AND status IN ('running', 'queued', 'waiting_for_approval', 'waiting_for_user')`,
      [executionId],
    );
    await q.query(
      `UPDATE browser_approvals SET status = 'rejected', decided_by = $2, decided_at = now() WHERE execution_id = $1 AND status = 'pending'`,
      [executionId, userId],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'workflow.cancelled', resourceType: 'workflow_execution', resourceId: executionId });
  });
  return { cancelled: true };
}

/* -------------------------------------------------------------------------- */
/* Sensitive-action approvals for automations                                 */
/* -------------------------------------------------------------------------- */

export async function listWorkflowApprovals(orgId: string, status?: string) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'a.org_id = $1';
    if (status) {
      params.push(status);
      where += ` AND a.status = $${params.length}`;
    }
    const { rows } = await q.query(
      `SELECT a.id, a.workflow_id, a.execution_id, a.step_id, a.step_name, a.action, a.reason, a.status,
              a.created_at, a.decided_at, a.expires_at, w.name AS workflow_name, e.status AS execution_status
       FROM browser_approvals a
       LEFT JOIN workflows w ON w.id = a.workflow_id
       LEFT JOIN workflow_executions e ON e.id = a.execution_id
       WHERE ${where}
       ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT 50`,
      params,
    );
    return rows;
  });
}

/**
 * Approves or rejects a paused automation. Approval is bound to the exact
 * execution and step, expires, and can only be decided once. Approval resumes
 * the run in the worker; rejection cancels it.
 */
export async function decideWorkflowApproval(orgId: string, userId: string, approvalId: string, approved: boolean) {
  const approval = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_approvals WHERE id = $1 AND org_id = $2', [approvalId, orgId]);
    return rows[0] ?? null;
  });
  if (!approval) throw ApiError.notFound('Approval request not found');
  if (approval.status !== 'pending') throw ApiError.conflict('This approval request was already handled');
  if (approval.expires_at && new Date(approval.expires_at).getTime() < Date.now()) {
    await withTenant({ orgId }, async (q) => {
      await q.query(`UPDATE browser_approvals SET status = 'expired', decided_at = now() WHERE id = $1`, [approvalId]);
      await q.query(
        `UPDATE workflow_executions SET status = 'cancelled', error = 'Approval expired', finished_at = now()
         WHERE id = $1 AND status = 'waiting_for_approval'`,
        [approval.execution_id],
      );
    });
    throw ApiError.forbidden('This approval request has expired. Run the automation again.', 'approval_expired');
  }

  await withTenant({ orgId, userId }, async (q) => {
    await q.query(`UPDATE browser_approvals SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [
      approvalId,
      approved ? 'approved' : 'rejected',
      userId,
    ]);
    if (approved) {
      await q.query(`UPDATE workflow_executions SET status = 'queued' WHERE id = $1 AND status = 'waiting_for_approval'`, [approval.execution_id]);
    } else {
      await q.query(
        `UPDATE workflow_executions SET status = 'cancelled', error = $2, finished_at = now()
         WHERE id = $1 AND status = 'waiting_for_approval'`,
        [approval.execution_id, `Rejected by user at step "${approval.step_name}"`],
      );
      await q.query(`UPDATE workflows SET last_run_at = now(), last_status = 'cancelled', run_count = run_count + 1 WHERE id = $1`, [approval.workflow_id]);
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: approved ? 'browser.approval_approved' : 'browser.approval_rejected',
      resourceType: 'workflow_execution',
      resourceId: approval.execution_id,
      metadata: { approvalId, step: approval.step_name, action: approval.action },
    });
  });

  if (!approved) {
    return { ok: true, approved: false, executionId: approval.execution_id, message: 'Rejected. The automation was cancelled.' };
  }

  const execution = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM workflow_executions WHERE id = $1 AND org_id = $2', [approval.execution_id, orgId]);
    return rows[0] ?? null;
  });
  if (!execution) throw ApiError.notFound('Execution not found');
  await withTenant({ orgId }, async (q) => {
    const state = execution.resume_state && typeof execution.resume_state === 'object' ? execution.resume_state : {};
    await q.query('UPDATE workflow_executions SET resume_state = $2 WHERE id = $1', [
      execution.id,
      JSON.stringify({ ...state, approvedStepId: approval.step_id ?? state.approvedStepId ?? null }),
    ]);
  });
  const jobId = await enqueue(
    'workflow.run',
    {
      orgId,
      workflowId: approval.workflow_id,
      trigger: 'approval',
      input: execution.input ?? {},
      resumeExecutionId: execution.id,
    },
    { orgId, priority: 1 },
  );
  return { ok: true, approved: true, executionId: execution.id, queued: true, jobId, message: 'Approved. The automation resumes in the worker.' };
}

export async function getExecutionDetail(orgId: string, executionId: string) {
  const execution = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM workflow_executions WHERE id = $1 AND org_id = $2', [executionId, orgId]);
    return rows[0] ?? null;
  });
  if (!execution) throw ApiError.notFound('Execution not found');
  return execution;
}

export async function findWorkflowByWebhookToken(token: string) {
  const { rows } = await dbQuery<any>(
    `SELECT id, org_id, name, is_enabled FROM workflows
     WHERE trigger_type = 'webhook' AND trigger_config->>'token' = $1`,
    [token],
  );
  return rows[0] ?? null;
}
