import { dbQuery, withPlatform } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { composioConfigured } from '../lib/composio.js';

/**
 * Platform-owner integration management. Aggregates only, never tokens or
 * credentials; every mutation is audited.
 */

export async function listProviderHealth() {
  const catalog = await dbQuery<any>(
    `SELECT i.id, i.name, i.category, i.provider, i.auth_type, i.enabled_globally, i.logo_url,
            (SELECT COUNT(*)::int FROM integration_credentials c WHERE c.integration_id = i.id AND c.revoked_at IS NULL) AS connections,
            (SELECT COUNT(DISTINCT c.org_id)::int FROM integration_credentials c WHERE c.integration_id = i.id AND c.revoked_at IS NULL) AS organizations,
            (SELECT COUNT(*)::int FROM tools t WHERE t.integration_id = i.id) AS tools
     FROM integrations i
     ORDER BY i.sort_order, i.name`,
  );
  const executions = await dbQuery<any>(
    `SELECT t.integration_id, COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE te.status = 'success')::int AS success,
            COUNT(*) FILTER (WHERE te.status IN ('error', 'timeout'))::int AS failed,
            COUNT(*) FILTER (WHERE te.status = 'pending_approval')::int AS pending,
            COALESCE(AVG(te.duration_ms) FILTER (WHERE te.duration_ms IS NOT NULL), 0)::int AS avg_ms,
            MAX(te.created_at) AS last_at
     FROM tool_executions te JOIN tools t ON t.id = te.tool_id
     WHERE t.kind = 'integration'
     GROUP BY t.integration_id`,
  );
  const errors = await dbQuery<any>(
    `SELECT i.id, i.name, COUNT(*)::int AS failures, MAX(c.last_error) AS last_error, MAX(c.updated_at) AS last_at
     FROM integration_credentials c JOIN integrations i ON i.id = c.integration_id
     WHERE c.status = 'error' AND c.revoked_at IS NULL
     GROUP BY i.id, i.name ORDER BY failures DESC LIMIT 25`,
  );
  const usage = await dbQuery<any>(
    `SELECT t.integration_id, i.name, COUNT(*)::int AS calls
     FROM tool_executions te JOIN tools t ON t.id = te.tool_id JOIN integrations i ON i.id = t.integration_id
     WHERE t.kind = 'integration' AND te.created_at > now() - interval '30 days'
     GROUP BY t.integration_id, i.name ORDER BY calls DESC LIMIT 25`,
  );
  const execByIntegration = new Map(executions.rows.map((row) => [row.integration_id, row]));
  return {
    composio: { configured: composioConfigured() },
    providers: catalog.rows.map((row) => {
      const stats = execByIntegration.get(row.id);
      return {
        id: row.id,
        name: row.name,
        category: row.category,
        provider: row.provider,
        authType: row.auth_type,
        logoUrl: row.logo_url,
        enabled: row.enabled_globally,
        connections: Number(row.connections ?? 0),
        organizations: Number(row.organizations ?? 0),
        tools: Number(row.tools ?? 0),
        executions: Number(stats?.total ?? 0),
        success: Number(stats?.success ?? 0),
        failed: Number(stats?.failed ?? 0),
        pending: Number(stats?.pending ?? 0),
        avgMs: Number(stats?.avg_ms ?? 0),
        lastExecutionAt: stats?.last_at ?? null,
      };
    }),
    errors: errors.rows.map((row) => ({
      integrationId: row.id,
      name: row.name,
      failures: Number(row.failures ?? 0),
      lastError: row.last_error,
      lastAt: row.last_at,
    })),
    usage: usage.rows.map((row) => ({ integrationId: row.integration_id, name: row.name, calls: Number(row.calls ?? 0) })),
  };
}

export async function setProviderEnabled(actorUserId: string, integrationId: string, enabled: boolean, ip?: string | null) {
  const row = (await dbQuery<any>('SELECT id, name FROM integrations WHERE id = $1', [integrationId])).rows[0];
  if (!row) throw ApiError.notFound('Unknown integration provider');
  await dbQuery('UPDATE integrations SET enabled_globally = $2 WHERE id = $1', [integrationId, enabled]);
  await withPlatform(async (q) => {
    await recordAudit(q, {
      orgId: null,
      actorUserId,
      action: enabled ? 'admin.integration_enabled' : 'admin.integration_disabled',
      resourceType: 'integration',
      resourceId: integrationId,
      metadata: { name: row.name },
      ip,
    });
  });
  return { id: integrationId, enabled };
}
