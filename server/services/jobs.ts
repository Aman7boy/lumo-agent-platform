import { config } from '../config.js';
import { dbQuery } from '../db/index.js';
import { logger } from '../lib/logger.js';
import { orgIsActive } from './org-status.js';

export type JobType =
  | 'knowledge.process'
  | 'knowledge.reindex'
  | 'workflow.run'
  | 'workflow.schedule'
  | 'telegram.set_webhook'
  | 'telegram.retry'
  | 'memory.compact'
  | 'webhook.deliver'
  | 'ocr.process'
  | 'ocr.telegram_fetch'
  | 'browser.cleanup'
  | 'session.cleanup';

type Handler = (payload: Record<string, any>, job: { id: string; orgId: string | null; type: string }) => Promise<void>;

const handlers = new Map<string, Handler>();
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastScheduleSweep = 0;
let lastBrowserCleanup = 0;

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

async function claimJob(): Promise<{ id: string; type: string; org_id: string | null; payload: any; attempts: number; progress: any; cancelled_at: Date | null; completed_steps: number; total_steps: number } | null> {
  const { rows } = await dbQuery<any>(
    `UPDATE jobs SET status = 'running', locked_at = now(), started_at = coalesce(started_at, now()), attempts = attempts + 1
     WHERE id = (
       SELECT id FROM jobs
       WHERE status = 'queued' AND run_at <= now()
       ORDER BY priority DESC, run_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, type, org_id, payload, attempts, progress, cancelled_at, completed_steps, total_steps`,
  );
  return rows[0] ?? null;
}

export async function completeJob(id: string) {
  await dbQuery(`UPDATE jobs SET status = 'done', finished_at = now(), error = NULL, progress = '{"step": 100, "message": "completed"}'::jsonb, total_steps = completed_steps WHERE id = $1`, [id]);
}

async function failJob(id: string, attempts: number, maxAttempts: number, error: string) {
  if (attempts >= maxAttempts) {
    await dbQuery(`UPDATE jobs SET status = 'failed', finished_at = now(), error = $2, progress = '{"step": 0, "message": "failed after max attempts"}'::jsonb WHERE id = $1`, [id, error.slice(0, 2000)]);
    return;
  }
  const delaySeconds = Math.min(60 * 2 ** (attempts - 1), 900);
  await dbQuery(
    `UPDATE jobs SET status = 'queued', error = $2, run_at = now() + ($3 || ' seconds')::interval, progress = '{"step": 0, "message": "retrying"}'::jsonb, cancelled_at = NULL WHERE id = $1`,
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
      // Check for cancellation
      if (job.cancelled_at) {
        await dbQuery(`UPDATE jobs SET status = 'done', finished_at = now() WHERE id = $1`, [job.id]);
        continue;
      }
      const handler = handlers.get(job.type);
      if (!handler) {
        await failJob(job.id, 99, 1, `No handler registered for job type ${job.type}`);
        continue;
      }
      // Suspended or deleting workspaces stop consuming queued work. The job is
      // closed without running so the queue drains and data is preserved.
      if (job.org_id && !(await orgIsActive(job.org_id))) {
        await dbQuery(`UPDATE jobs SET status = 'done', finished_at = now(), error = 'skipped: workspace unavailable' WHERE id = $1`, [job.id]);
        continue;
      }
      try {
        // Update progress before running
        await dbQuery(`UPDATE jobs SET progress = '{"step": 1, "message": "running"}'::jsonb WHERE id = $1`, [job.id]);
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
      const { retryFailedTelegramEvents } = await import('./telegram-center.js');
      await retryFailedTelegramEvents().catch((error) => logger.warn('telegram retry sweep failed', { error: (error as Error).message }));
      const { purgeExpiredSessions } = await import('./auth.js');
      await purgeExpiredSessions().catch(() => {});
    }
    // Browser cleanup: purge expired live sessions and old artifacts every hour.
    if (now - lastBrowserCleanup > 3_600_000) {
      lastBrowserCleanup = now;
      const { cleanupBrowserData } = await import('./browser.js');
      const result = await cleanupBrowserData().catch((error) => {
        logger.warn('browser cleanup failed', { error: (error as Error).message });
        return null;
      });
      if (result && (result.removedArtifacts || result.expiredSessions)) {
        logger.info('browser cleanup finished', result);
      }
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
    `SELECT id, type, status, attempts, error, org_id, created_at, finished_at, progress, cancelled_at, completed_steps, total_steps FROM jobs ORDER BY created_at DESC LIMIT 25`,
  );
  return { counts: rows, recent: recent.rows };
}

export function registeredJobTypes(): string[] {
  return [...handlers.keys()];
}

export async function cancelJob(id: string, orgId: string): Promise<boolean> {
  const { rowCount } = await dbQuery(
    `UPDATE jobs SET status = 'done', cancelled_at = now(), finished_at = now() WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  return rowCount > 0;
}

export async function getJobProgress(id: string): Promise<{ progress: any; status: string; cancelled: boolean } | null> {
  const { rows } = await dbQuery<{ progress: any; status: string; cancelled_at: Date | null }>(
    `SELECT progress, status, cancelled_at FROM jobs WHERE id = $1`,
    [id],
  );
  if (!rows.length) return null;
  const row = rows[0];
  return {
    progress: row.progress ?? { step: 0, message: 'queued' },
    status: row.status,
    cancelled: row.cancelled_at !== null,
  };
}
