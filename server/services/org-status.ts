import { dbOne } from '../db/index.js';
import { ApiError } from '../lib/errors.js';

export interface OrgAvailability {
  status: string;
  deletionStatus: string;
  active: boolean;
}

/**
 * A workspace is usable only while active and not scheduled for deletion. This
 * is checked on every non-dashboard entry point (jobs, Telegram, public links)
 * because those paths do not pass through the authenticated request middleware.
 */
export async function getOrgAvailability(orgId: string | null): Promise<OrgAvailability> {
  if (!orgId) return { status: 'active', deletionStatus: 'none', active: true };
  const row = await dbOne<{ status: string; deletion_status: string }>(
    'SELECT status, deletion_status FROM organizations WHERE id = $1',
    [orgId],
  );
  if (!row) return { status: 'missing', deletionStatus: 'none', active: false };
  const active = row.status === 'active' && row.deletion_status === 'none';
  return { status: row.status, deletionStatus: row.deletion_status, active };
}

export async function orgIsActive(orgId: string | null): Promise<boolean> {
  return (await getOrgAvailability(orgId)).active;
}

export async function assertOrgActive(orgId: string | null, message = 'This workspace is suspended. Contact platform support.'): Promise<void> {
  if (await orgIsActive(orgId)) return;
  throw ApiError.forbidden(message, 'workspace_suspended');
}
