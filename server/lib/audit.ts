import type { Q } from '../db/index.js';
import { logger } from './logger.js';

export interface AuditEntry {
  orgId: string | null;
  actorUserId?: string | null;
  action: string;
  resourceType?: string;
  resourceId?: string;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

/** Writes an audit record inside the caller's transaction. Failure to audit is
 *  logged but never breaks the business operation. */
export async function recordAudit(q: Q, entry: AuditEntry): Promise<void> {
  try {
    await q.query(
      `INSERT INTO audit_logs (org_id, actor_user_id, action, resource_type, resource_id, metadata, ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entry.orgId,
        entry.actorUserId ?? null,
        entry.action,
        entry.resourceType ?? null,
        entry.resourceId ?? null,
        JSON.stringify(entry.metadata ?? {}),
        entry.ip ?? null,
      ],
    );
  } catch (error) {
    logger.warn('failed to write audit log', { action: entry.action, error: (error as Error).message });
  }
}
