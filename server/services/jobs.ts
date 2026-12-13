import { config } from '../config.js';
import { dbQuery } from '../db/index.js';
import { logger } from '../lib/logger.js';

export type JobType =
  | 'knowledge.process'
  | 'knowledge.reindex'
  | 'workflow.run'
  | 'workflow.schedule'
  | 'telegram.set_webhook'
  | 'memory.compact'
  | 'webhook.deliver'
  | 'ocr.process'
  | 'ocr.telegram_fetch'
  | 'session.cleanup';

type Handler = (payload: Record<string, any>, job: { id: string; orgId: string | null; type: string }) => Promise<void>;

const handlers = new Map<string, Handler>();
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastScheduleSweep = 0;

export function registerHandler(type: JobType, handler: Handler) {
  handlers.set(type, handler);
}

export async function enqueue(
  type: JobType,
  payload: Record<string, any>,
  options: { orgId?: string | null; runAt?: Date; priority?: number; maxAttempts?: number } = {},
): Promise<string> {
  const { rows } = await dbQuery<{ id: string }>(
    `INSERT INTO jobs (org_id, type, payload, run_at, priority, max_attempts)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      options.orgId ?? null,
      type,
      JSON.stringify(payload),
      (options.runAt ?? new Date()).toISOString(),
      options.priority ?? 0,
      options.maxAttempts ?? 3,
    ],
  );
  return rows[0]!.id;
}

async function claimJob(): Promise<{ id: string; type: string; org_id: string | null; payload: any; attempts: number } | null> {
  const { rows } = await dbQuery<any>(
    `UPDATE jobs SET status = 'running', locked_at = now(), started_at = coalesce(started_at, now()),
                     attempts = attempts + 1
     WHERE id = (
       SELECT id FROM jobs
       WHERE status = 'queued' AND run_at <= now()
       ORDER BY priority DESC, run_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, type, org_id, payload, attempts`,
  );
  return rows[0] ?? null;
}

async function completeJob(id: string) {
  await dbQuery(`UPDATE jobs SET status = 'done', finished_at = now(), error = NULL WHERE id = $1`, [id]);
}

async function failJob(id: string, attempts: number, maxAttempts: number, error: string) {
  if (attempts >= maxAttempts) {
    await dbQuery(`UPDATE jobs SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1`, [id, error.slice(0, 2000)]);
    return;
  }
  const delaySeconds = Math.min(60 * 2 ** (attempts - 1), 900);
  await dbQuery(
    `UPDATE jobs SET status = 'queued', error = $2, run_at = now() + ($3 || ' seconds')::interval WHERE id = $1`,
    [id, error.slice(0, 2000), String(delaySeconds)],
  );
}

async function tick() {
  if (running) return;
  running = true;
  try {
    for (let processed = 0; processed < 5; processed += 1) {
      const job = await claimJob();
      if (!job) break;
      const handler = handlers.get(job.type);
      if (!handler) {
        await failJob(job.id, 99, 1, `No handler registered for job type ${job.type}`);
        continue;
      }
      try {
        await handler(job.payload ?? {}, { id: job.id, orgId: job.org_id, type: job.type });
        await completeJob(job.id);
      } catch (error) {
        logger.warn('job failed', { jobId: job.id, type: job.type, error: (error as Error).message });
        await failJob(job.id, job.attempts, 3, (error as Error).message);
      }
    }

    // Schedule sweep: enqueue due scheduled workflows and clean up sessions.
    const now = Date.now();
    if (now - lastScheduleSweep > 60_000) {
      lastScheduleSweep = now;
      const { runDueSchedules } = await import('./workflows.js');
      await runDueSchedules().catch((error) => logger.warn('schedule sweep failed', { error: (error as Error).message }));
      const { purgeExpiredSessions } = await import('./auth.js');
      await purgeExpiredSessions().catch(() => {});
    }
  } catch (error) {
    logger.error('job worker tick failed', { error: (error as Error).message });
  } finally {
    running = false;
  }
}

export function startWorker() {
  if (!config.jobs.enabled || timer) return;
  timer = setInterval(() => {
    void tick();
  }, config.jobs.pollMs);
  logger.info('background job worker started', { pollMs: config.jobs.pollMs });
}

export function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

export async function jobStats() {
  const { rows } = await dbQuery<{ status: string; count: number }>(
    `SELECT status, COUNT(*)::int AS count FROM jobs GROUP BY status`,
  );
  const recent = await dbQuery<any>(
    `SELECT id, type, status, attempts, error, org_id, created_at, finished_at FROM jobs ORDER BY created_at DESC LIMIT 25`,
  );
  return { counts: rows, recent: recent.rows };
}

export function registeredJobTypes(): string[] {
  return [...handlers.keys()];
}
