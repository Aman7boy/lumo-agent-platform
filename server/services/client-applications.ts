import crypto from 'node:crypto';
import { config } from '../config.js';
import { withPlatform, withTenant, type Q } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { sha256, timingSafeEqualString } from '../lib/crypto.js';
import { publicBaseUrl } from '../lib/base-url.js';
import { originAllowed, signRuntimeToken, verifyRuntimeToken } from '../lib/runtime-token.js';
import { estimateProviderCostUsd } from '../lib/model-pricing.js';

export const RUNTIME_CAPABILITIES = [
  'agents:read',
  'chat',
  'conversations:read',
  'tools:execute',
  'documents:process',
  'usage:read',
] as const;

export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number];
export type ApplicationEnvironment = 'development' | 'staging' | 'production';

export interface RuntimeIdentity {
  applicationId: string;
  workspaceId: string;
  credentialId: string;
  clientId: string;
  name: string;
  domain: string;
  environment: ApplicationEnvironment;
  allowedCapabilities: RuntimeCapability[];
  status: string;
  statusReason: string | null;
}

export interface CredentialSecret {
  id: string;
  clientId: string;
  clientSecret: string;
  secretPrefix: string;
}

function value(value: unknown): string {
  return String(value ?? '').trim();
}

/** Accepts a bare hostname or an origin/URL and returns the normalized host. */
export function normalizeDomain(input: string): string {
  const raw = input.trim().toLowerCase();
  if (!raw || raw.includes('*') || raw.includes(' ')) {
    throw ApiError.badRequest('Enter a valid application domain, for example app.example.com');
  }
  let hostname: string;
  try {
    hostname = new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    throw ApiError.badRequest('Enter a valid application domain, for example app.example.com');
  }
  if (!hostname || hostname.length > 253 || !/^[a-z0-9.-]+$/.test(hostname) || hostname.startsWith('.') || hostname.endsWith('.')) {
    throw ApiError.badRequest('Enter a valid application domain, for example app.example.com');
  }
  return hostname;
}

function normalizeCapabilities(input: string[] | undefined): RuntimeCapability[] {
  if (!input) return [...RUNTIME_CAPABILITIES];
  const unique = [...new Set(input)];
  for (const capability of unique) {
    if (!(RUNTIME_CAPABILITIES as readonly string[]).includes(capability)) {
      throw ApiError.badRequest(`Unknown capability: ${capability}`);
    }
  }
  return unique as RuntimeCapability[];
}

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'app';
}

function newClientId(): string {
  return `app_${crypto.randomBytes(12).toString('hex')}`;
}

function newClientSecret(): string {
  return `lumo_app_${crypto.randomBytes(32).toString('base64url')}`;
}

function secretPrefix(secret: string): string {
  return `${secret.slice(0, 13)}…`;
}

function publicCredential(row: any) {
  return {
    id: row.id,
    applicationId: row.application_id,
    clientId: row.client_id,
    secretPrefix: row.secret_prefix,
    label: row.label,
    status: row.status,
    rotatedFrom: row.rotated_from,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    action:
      row.rotated_from != null
        ? 'rotated'
        : row.revoked_reason === 'rotated'
          ? 'rotated_out'
          : row.revoked_at
            ? 'revoked'
            : 'created',
  };
}

function publicApplication(row: any) {
  return {
    id: row.id,
    workspaceId: row.org_id,
    name: row.name,
    slug: row.slug,
    domain: row.domain,
    environment: row.environment,
    status: row.status,
    statusReason: row.status_reason ?? null,
    allowedCapabilities: row.allowed_capabilities ?? [],
    agents: row.agents ?? [],
    activeCredentials: Number(row.active_credentials ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at ?? null,
  };
}

async function verifiedAgentIds(q: Q, orgId: string, agentIds: string[]): Promise<string[]> {
  const unique = [...new Set(agentIds)];
  if (!unique.length) return [];
  if (unique.length > 50) throw ApiError.badRequest('An application can be assigned to at most 50 agents');
  const { rows } = await q.query<{ id: string }>(
    `SELECT id FROM agents WHERE org_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
    [orgId, unique],
  );
  if (rows.length !== unique.length) {
    throw ApiError.badRequest('One or more selected agents are not available in this workspace');
  }
  return unique;
}

async function insertCredential(
  q: Q,
  orgId: string,
  applicationId: string,
  userId: string | null,
  options: { label?: string | null; rotatedFrom?: string | null } = {},
): Promise<CredentialSecret> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const clientId = newClientId();
    const clientSecret = newClientSecret();
    try {
      const { rows } = await q.query<{ id: string; secret_prefix: string }>(
        `INSERT INTO client_application_credentials
           (org_id, application_id, client_id, secret_hash, secret_prefix, label, rotated_from, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, secret_prefix`,
        [
          orgId,
          applicationId,
          clientId,
          sha256(clientSecret),
          secretPrefix(clientSecret),
          options.label?.trim() || null,
          options.rotatedFrom ?? null,
          userId,
        ],
      );
      return { id: rows[0]!.id, clientId, clientSecret, secretPrefix: rows[0]!.secret_prefix };
    } catch (error) {
      if ((error as { code?: string }).code === '23505' && attempt < 4) continue;
      throw error;
    }
  }
  throw new Error('Could not allocate a unique application client id');
}

async function loadApplicationRow(q: Q, orgId: string, appId: string): Promise<any> {
  const { rows } = await q.query<any>(
    `SELECT ca.*,
            (SELECT COUNT(*)::int FROM client_application_credentials c
              WHERE c.application_id = ca.id AND c.status = 'active') AS active_credentials,
            COALESCE((
              SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'status', a.status) ORDER BY a.name)
              FROM client_application_agents caa JOIN agents a ON a.id = caa.agent_id
              WHERE caa.application_id = ca.id
            ), '[]'::json) AS agents
     FROM client_applications ca
     WHERE ca.id = $1 AND ca.org_id = $2`,
    [appId, orgId],
  );
  if (!rows.length) throw ApiError.notFound('Application not found');
  return rows[0];
}

/* ------------------------------ tenant registry --------------------------- */

export async function listApplications(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT ca.*,
              (SELECT COUNT(*)::int FROM client_application_credentials c
                WHERE c.application_id = ca.id AND c.status = 'active') AS active_credentials,
              COALESCE((
                SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'status', a.status) ORDER BY a.name)
                FROM client_application_agents caa JOIN agents a ON a.id = caa.agent_id
                WHERE caa.application_id = ca.id
              ), '[]'::json) AS agents,
              (SELECT COUNT(*)::int FROM runtime_requests r WHERE r.application_id = ca.id) AS request_count,
              (SELECT MAX(r.created_at) FROM runtime_requests r WHERE r.application_id = ca.id) AS last_request_at,
              (SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0)::bigint
                 FROM application_usage_events u
                WHERE u.application_id = ca.id AND u.created_at >= date_trunc('month', now())) AS tokens_month,
              (SELECT COALESCE(SUM(u.estimated_cost_usd), 0)::float
                 FROM application_usage_events u
                WHERE u.application_id = ca.id AND u.created_at >= date_trunc('month', now())) AS cost_month
       FROM client_applications ca
       WHERE ca.org_id = $1
       ORDER BY ca.created_at DESC`,
      [orgId],
    );
    return rows.map((row) => ({
      ...publicApplication(row),
      requestCount: Number(row.request_count ?? 0),
      lastRequestAt: row.last_request_at ?? null,
      tokensMonth: Number(row.tokens_month ?? 0),
      costMonthUsd: Number(row.cost_month ?? 0),
    }));
  });
}

export async function getApplication(orgId: string, appId: string) {
  return withTenant({ orgId }, async (q) => {
    const row = await loadApplicationRow(q, orgId, appId);
    const credentials = await q.query<any>(
      `SELECT id, application_id, client_id, secret_prefix, label, status, rotated_from, revoked_at,
              revoked_reason, last_used_at, created_at
       FROM client_application_credentials WHERE org_id = $1 AND application_id = $2
       ORDER BY created_at DESC`,
      [orgId, appId],
    );
    const events = await q.query<any>(
      `SELECT id, action, from_domain, to_domain, from_environment, to_environment, metadata, created_at
       FROM application_hosting_events WHERE org_id = $1 AND application_id = $2
       ORDER BY created_at DESC LIMIT 25`,
      [orgId, appId],
    );
    return {
      application: publicApplication(row),
      credentials: credentials.rows.map(publicCredential),
      hostingEvents: events.rows.map((event) => ({
        id: event.id,
        action: event.action,
        fromDomain: event.from_domain,
        toDomain: event.to_domain,
        fromEnvironment: event.from_environment,
        toEnvironment: event.to_environment,
        metadata: event.metadata,
        createdAt: event.created_at,
      })),
    };
  });
}

export interface CreateApplicationInput {
  name: string;
  domain: string;
  environment?: ApplicationEnvironment;
  agentIds?: string[];
  allowedCapabilities?: string[];
}

export async function createApplication(orgId: string, userId: string, input: CreateApplicationInput) {
  const name = input.name.trim();
  if (name.length < 2) throw ApiError.badRequest('Application name is too short');
  const domain = normalizeDomain(input.domain);
  const capabilities = normalizeCapabilities(input.allowedCapabilities);
  const baseSlug = slugify(name);

  return withTenant({ orgId, userId }, async (q) => {
    const agentIds = await verifiedAgentIds(q, orgId, input.agentIds ?? []);
    let slug = baseSlug;
    for (let attempt = 2; attempt < 100; attempt += 1) {
      const taken = await q.query('SELECT 1 FROM client_applications WHERE org_id = $1 AND slug = $2', [orgId, slug]);
      if (!taken.rows.length) break;
      slug = `${baseSlug}-${attempt}`;
    }
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO client_applications (org_id, name, slug, domain, environment, allowed_capabilities, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [orgId, name, slug, domain, input.environment ?? 'development', capabilities, userId],
    );
    const appId = rows[0]!.id;
    for (const agentId of agentIds) {
      await q.query(
        'INSERT INTO client_application_agents (org_id, application_id, agent_id) VALUES ($1,$2,$3)',
        [orgId, appId, agentId],
      );
    }
    const credential = await insertCredential(q, orgId, appId, userId, { label: 'Primary' });
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.created',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { name, domain, environment: input.environment ?? 'development', agentIds, capabilities },
    });
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.credential_created',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { credentialId: credential.id, clientId: credential.clientId },
    });
    const row = await loadApplicationRow(q, orgId, appId);
    return {
      application: publicApplication(row),
      credential: {
        id: credential.id,
        clientId: credential.clientId,
        secretPrefix: credential.secretPrefix,
        clientSecret: credential.clientSecret,
      },
    };
  });
}

export interface UpdateApplicationInput {
  name?: string;
  domain?: string;
  environment?: ApplicationEnvironment;
  agentIds?: string[];
  allowedCapabilities?: string[];
  status?: 'active' | 'suspended';
}

export async function updateApplication(orgId: string, userId: string, appId: string, input: UpdateApplicationInput) {
  return withTenant({ orgId, userId }, async (q) => {
    const existing = await loadApplicationRow(q, orgId, appId);
    if (existing.status === 'revoked') throw ApiError.conflict('This application has been revoked and cannot be changed');
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (column: string, valueToSet: unknown) => {
      if (valueToSet === undefined) return;
      values.push(valueToSet);
      sets.push(`${column} = $${values.length}`);
    };
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name.length < 2) throw ApiError.badRequest('Application name is too short');
      push('name', name);
    }
    if (input.domain !== undefined) push('domain', normalizeDomain(input.domain));
    if (input.environment !== undefined) push('environment', input.environment);
    if (input.allowedCapabilities !== undefined) push('allowed_capabilities', normalizeCapabilities(input.allowedCapabilities));
    if (input.status !== undefined) {
      push('status', input.status);
      push('status_reason', input.status === 'suspended' ? 'Suspended by workspace' : null);
    }
    if (sets.length) {
      values.push(appId, orgId);
      await q.query(
        `UPDATE client_applications SET ${sets.join(', ')}, updated_at = now()
         WHERE id = $${values.length - 1} AND org_id = $${values.length}`,
        values,
      );
    }
    if (input.agentIds !== undefined) {
      const agentIds = await verifiedAgentIds(q, orgId, input.agentIds);
      await q.query('DELETE FROM client_application_agents WHERE org_id = $1 AND application_id = $2', [orgId, appId]);
      for (const agentId of agentIds) {
        await q.query('INSERT INTO client_application_agents (org_id, application_id, agent_id) VALUES ($1,$2,$3)', [
          orgId,
          appId,
          agentId,
        ]);
      }
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.updated',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { ...input } as Record<string, unknown>,
    });
    const row = await loadApplicationRow(q, orgId, appId);
    return { application: publicApplication(row) };
  });
}

export async function createCredential(orgId: string, userId: string, appId: string, label?: string | null) {
  return withTenant({ orgId, userId }, async (q) => {
    const app = await loadApplicationRow(q, orgId, appId);
    if (app.status === 'revoked') throw ApiError.conflict('This application has been revoked');
    const credential = await insertCredential(q, orgId, appId, userId, { label });
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.credential_created',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { credentialId: credential.id, clientId: credential.clientId, label: label ?? null },
    });
    return { credential };
  });
}

export async function rotateCredential(orgId: string, userId: string, appId: string, label?: string | null) {
  return withTenant({ orgId, userId }, async (q) => {
    const app = await loadApplicationRow(q, orgId, appId);
    if (app.status === 'revoked') throw ApiError.conflict('This application has been revoked');
    const active = await q.query<{ id: string }>(
      `UPDATE client_application_credentials
         SET status = 'revoked', revoked_at = now(), revoked_by = $3, revoked_reason = 'rotated'
       WHERE org_id = $1 AND application_id = $2 AND status = 'active'
       RETURNING id`,
      [orgId, appId, userId],
    );
    const rotatedFrom = active.rows[0]?.id ?? null;
    const credential = await insertCredential(q, orgId, appId, userId, {
      label: label ?? 'Rotated',
      rotatedFrom,
    });
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.credential_rotated',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { credentialId: credential.id, clientId: credential.clientId, revokedCount: active.rowCount ?? 0 },
    });
    return { credential, revokedCredentials: active.rowCount ?? 0 };
  });
}

export async function revokeCredential(orgId: string, userId: string, appId: string, credentialId: string, reason = 'revoked') {
  return withTenant({ orgId, userId }, async (q) => {
    const result = await q.query(
      `UPDATE client_application_credentials
         SET status = 'revoked', revoked_at = now(), revoked_by = $4, revoked_reason = $5
       WHERE id = $1 AND org_id = $2 AND application_id = $3 AND status = 'active'`,
      [credentialId, orgId, appId, userId, reason],
    );
    if (!result.rowCount) throw ApiError.notFound('Active credential not found');
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.credential_revoked',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { credentialId, reason },
    });
    return { ok: true };
  });
}

export async function revokeApplication(orgId: string, userId: string, appId: string, reason = 'revoked_by_workspace') {
  return withTenant({ orgId, userId }, async (q) => {
    const app = await loadApplicationRow(q, orgId, appId);
    if (app.status === 'revoked') return { ok: true };
    await q.query(
      `UPDATE client_applications SET status = 'revoked', status_reason = $3, revoked_at = now(), updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [appId, orgId, reason],
    );
    await q.query(
      `UPDATE client_application_credentials
         SET status = 'revoked', revoked_at = now(), revoked_by = $3, revoked_reason = 'application_revoked'
       WHERE org_id = $1 AND application_id = $2 AND status = 'active'`,
      [orgId, appId, userId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.revoked',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { name: app.name, reason },
    });
    return { ok: true };
  });
}

export interface HandoverInput {
  domain: string;
  environment: ApplicationEnvironment;
  rotateCredential?: boolean;
  notes?: string;
}

export async function handoverApplication(orgId: string, userId: string, appId: string, input: HandoverInput) {
  const domain = normalizeDomain(input.domain);
  const rotate = input.rotateCredential !== false;
  const result = await withTenant({ orgId, userId }, async (q) => {
    const app = await loadApplicationRow(q, orgId, appId);
    if (app.status === 'revoked') throw ApiError.conflict('This application has been revoked');
    if (app.status !== 'active') throw ApiError.conflict('Resume this application before configuring a handover');
    await q.query(
      `UPDATE client_applications SET domain = $3, environment = $4, updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [appId, orgId, domain, input.environment],
    );
    await q.query(
      `INSERT INTO application_hosting_events
         (org_id, application_id, from_domain, to_domain, from_environment, to_environment, metadata, actor_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        orgId,
        appId,
        app.domain,
        domain,
        app.environment,
        input.environment,
        JSON.stringify({ notes: input.notes ?? null, rotatedCredential: rotate }),
        userId,
      ],
    );
    let credential: CredentialSecret | null = null;
    if (rotate) {
      const active = await q.query<{ id: string }>(
        `UPDATE client_application_credentials
           SET status = 'revoked', revoked_at = now(), revoked_by = $3, revoked_reason = 'handover'
         WHERE org_id = $1 AND application_id = $2 AND status = 'active'
         RETURNING id`,
        [orgId, appId, userId],
      );
      credential = await insertCredential(q, orgId, appId, userId, {
        label: `${input.environment} handover`,
        rotatedFrom: active.rows[0]?.id ?? null,
      });
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'application.handover_configured',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: {
        fromDomain: app.domain,
        toDomain: domain,
        fromEnvironment: app.environment,
        toEnvironment: input.environment,
        rotatedCredential: rotate,
      },
    });
    const assigned = await q.query<{ agent_id: string }>(
      'SELECT agent_id FROM client_application_agents WHERE org_id = $1 AND application_id = $2',
      [orgId, appId],
    );
    const row = await loadApplicationRow(q, orgId, appId);
    return {
      application: publicApplication(row),
      credential,
      assignedAgentIds: assigned.rows.map((item) => item.agent_id),
      fromDomain: app.domain,
      fromEnvironment: app.environment,
    };
  });
  const base = publicBaseUrl().replace(/\/$/, '');
  return {
    ...result,
    manifest: {
      applicationId: appId,
      name: result.application.name,
      environment: result.application.environment,
      domain: result.application.domain,
      apiVersion: 'v2',
      runtimeApiBaseUrl: `${base}/api/v2`,
      tokenEndpoint: `${base}/api/v2/auth/token`,
      assignedAgentIds: result.assignedAgentIds,
      allowedCapabilities: result.application.allowedCapabilities,
      note: 'Point the client application backend at the runtime API and use the new credential. The assigned agents, conversations, memory, integrations and database stay in Lumo and are not migrated.',
    },
  };
}

/* ---------------------------- runtime authentication ---------------------- */

interface CredentialLookupRow {
  credential_id: string;
  org_id: string;
  application_id: string;
  client_id: string;
  secret_hash: string;
  credential_status: string;
  credential_revoked_at: string | null;
  name: string;
  domain: string;
  environment: ApplicationEnvironment;
  application_status: string;
  status_reason: string | null;
  allowed_capabilities: string[];
  org_status: string;
  deletion_status: string;
}

function authDenied(status: number, message: string, code: string, context: Record<string, unknown> = {}): ApiError {
  const error = new ApiError(status, message, code, undefined, code);
  (error as any).runtimeContext = context;
  return error;
}

function toIdentity(row: CredentialLookupRow): RuntimeIdentity {
  return {
    applicationId: row.application_id,
    workspaceId: row.org_id,
    credentialId: row.credential_id,
    clientId: row.client_id,
    name: row.name,
    domain: row.domain,
    environment: row.environment,
    allowedCapabilities: (row.allowed_capabilities ?? []) as RuntimeCapability[],
    status: row.application_status,
    statusReason: row.status_reason ?? null,
  };
}

function assertRuntimeUsable(row: CredentialLookupRow, headers: { origin?: string; referer?: string; 'x-forwarded-host'?: string }): void {
  const context = { applicationId: row.application_id, orgId: row.org_id, credentialId: row.credential_id };
  if (row.credential_status !== 'active' || row.credential_revoked_at) {
    throw authDenied(401, 'This application credential has been revoked.', 'credential_revoked', context);
  }
  if (row.application_status === 'revoked') {
    throw authDenied(403, 'This application has been revoked by its workspace or the platform.', 'application_revoked', context);
  }
  if (row.application_status === 'suspended') {
    throw authDenied(403, row.status_reason || 'This application is suspended.', 'application_suspended', context);
  }
  if (row.org_status !== 'active' || row.deletion_status !== 'none') {
    throw authDenied(403, 'This workspace is suspended. Contact platform support.', 'workspace_suspended', context);
  }
  if (!originAllowed(row.domain, headers)) {
    throw authDenied(403, `Requests from this origin are not allowed for this application domain (${row.domain}).`, 'origin_not_allowed', context);
  }
}

const CREDENTIAL_LOOKUP_SQL = `
  SELECT c.id AS credential_id, c.org_id, c.application_id, c.client_id, c.secret_hash,
         c.status AS credential_status, c.revoked_at AS credential_revoked_at,
         a.name, a.domain, a.environment, a.status AS application_status,
         a.status_reason, a.allowed_capabilities,
         o.status AS org_status, o.deletion_status
  FROM client_application_credentials c
  JOIN client_applications a ON a.id = c.application_id
  JOIN organizations o ON o.id = c.org_id`;

export async function authenticateClientCredentials(
  clientId: string,
  clientSecret: string,
  headers: { origin?: string; referer?: string; 'x-forwarded-host'?: string } = {},
): Promise<{ identity: RuntimeIdentity; token: string; expiresAt: string; expiresIn: number }> {
  if (!clientId || !clientSecret) {
    throw authDenied(401, 'Provide clientId and clientSecret.', 'invalid_client');
  }
  const row = await withPlatform(async (q) => {
    const { rows } = await q.query<CredentialLookupRow>(`${CREDENTIAL_LOOKUP_SQL} WHERE c.client_id = $1`, [clientId]);
    return rows[0] ?? null;
  });
  if (!row) throw authDenied(401, 'Invalid application credentials.', 'invalid_client');
  const suppliedHash = sha256(clientSecret);
  if (!timingSafeEqualString(suppliedHash, row.secret_hash)) {
    throw authDenied(401, 'Invalid application credentials.', 'invalid_client');
  }
  assertRuntimeUsable(row, headers);
  await withPlatform(async (q) => {
    await q.query('UPDATE client_application_credentials SET last_used_at = now() WHERE id = $1', [row.credential_id]);
  });
  const identity = toIdentity(row);
  const issued = signRuntimeToken({ appId: identity.applicationId, orgId: identity.workspaceId, credId: identity.credentialId });
  return { identity, token: issued.token, expiresAt: issued.expiresAt, expiresIn: issued.expiresIn };
}

export async function authenticateRuntimeToken(
  token: string,
  headers: { origin?: string; referer?: string; 'x-forwarded-host'?: string } = {},
): Promise<RuntimeIdentity> {
  const payload = verifyRuntimeToken(token);
  if (!payload) throw authDenied(401, 'Invalid or expired runtime access token.', 'invalid_token');
  const row = await withPlatform(async (q) => {
    const { rows } = await q.query<CredentialLookupRow>(`${CREDENTIAL_LOOKUP_SQL} WHERE c.id = $1`, [payload.credId]);
    return rows[0] ?? null;
  });
  if (!row) throw authDenied(401, 'Invalid runtime access token.', 'invalid_token');
  if (row.application_id !== payload.appId || row.org_id !== payload.orgId) {
    throw authDenied(401, 'Invalid runtime access token.', 'invalid_token');
  }
  assertRuntimeUsable(row, headers);
  await withPlatform(async (q) => {
    await q.query('UPDATE client_application_credentials SET last_used_at = now() WHERE id = $1', [row.credential_id]);
  });
  return toIdentity(row);
}

export function requireRuntimeCapability(identity: RuntimeIdentity, capability: RuntimeCapability): void {
  if (!identity.allowedCapabilities.includes(capability)) {
    throw new ApiError(
      403,
      `This application is not allowed the ${capability} capability. Grant it in the application settings.`,
      'capability_not_granted',
      undefined,
      'capability_not_granted',
    );
  }
}

/* ------------------------------ runtime data ------------------------------ */

export async function listAssignedAgents(orgId: string, appId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT a.id, a.name, a.description, a.status, a.category, a.avatar_color, a.updated_at
       FROM client_application_agents caa
       JOIN agents a ON a.id = caa.agent_id
       WHERE caa.org_id = $1 AND caa.application_id = $2 AND a.deleted_at IS NULL
       ORDER BY a.name`,
      [orgId, appId],
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      category: row.category,
      avatarColor: row.avatar_color,
      updatedAt: row.updated_at,
    }));
  });
}

export async function getAssignedAgent(orgId: string, appId: string, agentId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT a.id, a.name, a.description, a.status, a.category, a.avatar_color, a.updated_at
       FROM client_application_agents caa
       JOIN agents a ON a.id = caa.agent_id
       WHERE caa.org_id = $1 AND caa.application_id = $2 AND caa.agent_id = $3 AND a.deleted_at IS NULL`,
      [orgId, appId, agentId],
    );
    if (!rows.length) throw ApiError.notFound('Agent not found for this application');
    const row = rows[0];
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      category: row.category,
      avatarColor: row.avatar_color,
      updatedAt: row.updated_at,
    };
  });
}

export async function assertAssignedAgent(orgId: string, appId: string, agentId: string): Promise<void> {
  await getAssignedAgent(orgId, appId, agentId);
}

export async function listRuntimeConversations(orgId: string, appId: string, options: { agentId?: string | null; limit?: number } = {}) {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId, appId];
    let where = 'c.org_id = $1 AND c.application_id = $2';
    if (options.agentId) {
      params.push(options.agentId);
      where += ` AND c.agent_id = $${params.length}`;
    }
    params.push(limit);
    const { rows } = await q.query<any>(
      `SELECT c.id, c.agent_id, c.channel, c.title, c.status, c.last_message_at, c.created_at,
              a.name AS agent_name,
              (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c JOIN agents a ON a.id = c.agent_id
       WHERE ${where}
       ORDER BY c.last_message_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      channel: row.channel,
      title: row.title,
      status: row.status,
      messageCount: Number(row.message_count ?? 0),
      lastMessageAt: row.last_message_at,
      createdAt: row.created_at,
    }));
  });
}

export async function getRuntimeConversation(orgId: string, appId: string, conversationId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.id, c.agent_id, c.channel, c.title, c.status, c.last_message_at, c.created_at,
              a.name AS agent_name, a.avatar_color, a.status AS agent_status
       FROM conversations c JOIN agents a ON a.id = c.agent_id
       WHERE c.id = $1 AND c.org_id = $2 AND c.application_id = $3`,
      [conversationId, orgId, appId],
    );
    const conversation = rows[0];
    if (!conversation) throw ApiError.notFound('Conversation not found');
    const messages = await q.query<any>(
      `SELECT id, role, content, tool_calls, tool_call_id, tool_name, tokens_in, tokens_out, model, provider,
              latency_ms, status, error, created_at
       FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC LIMIT 500`,
      [conversationId],
    );
    const approvals = await q.query<any>(
      `SELECT id, tool_key, arguments, status, created_at FROM tool_executions
       WHERE conversation_id = $1 AND status = 'pending_approval'`,
      [conversationId],
    );
    return {
      conversation: {
        id: conversation.id,
        agentId: conversation.agent_id,
        agentName: conversation.agent_name,
        avatarColor: conversation.avatar_color,
        channel: conversation.channel,
        title: conversation.title,
        status: conversation.status,
        lastMessageAt: conversation.last_message_at,
        createdAt: conversation.created_at,
      },
      messages: messages.rows.map((row) => ({
        id: row.id,
        role: row.role,
        content: row.content,
        toolCalls: row.tool_calls,
        toolCallId: row.tool_call_id,
        toolName: row.tool_name,
        tokensIn: row.tokens_in,
        tokensOut: row.tokens_out,
        model: row.model,
        provider: row.provider,
        latencyMs: row.latency_ms,
        status: row.status,
        error: row.error,
        createdAt: row.created_at,
      })),
      pendingApprovals: approvals.rows,
    };
  });
}

export async function assertRuntimeConversation(
  orgId: string,
  appId: string,
  conversationId: string,
  agentId?: string | null,
): Promise<{ id: string; agent_id: string; channel: string }> {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [conversationId, orgId, appId];
    let sql = 'SELECT id, agent_id, channel FROM conversations WHERE id = $1 AND org_id = $2 AND application_id = $3';
    if (agentId) {
      params.push(agentId);
      sql += ` AND agent_id = $${params.length}`;
    }
    const { rows } = await q.query<{ id: string; agent_id: string; channel: string }>(sql, params);
    if (!rows.length) throw ApiError.notFound('Conversation not found');
    return rows[0]!;
  });
}

export async function getRuntimeFile(orgId: string, appId: string, fileId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT ks.id, ks.name, ks.type, ks.status, ks.chunk_count, ks.size_bytes, ks.error, ks.created_at, ks.updated_at,
              (SELECT COUNT(*)::int FROM agent_knowledge ak WHERE ak.knowledge_source_id = ks.id AND ak.org_id = ks.org_id) AS agent_count,
              COALESCE((
                SELECT json_agg(json_build_object('id', d.id, 'name', d.name, 'sizeBytes', d.size_bytes, 'status', d.status))
                FROM documents d WHERE d.knowledge_source_id = ks.id
              ), '[]'::json) AS documents
       FROM knowledge_sources ks
       WHERE ks.id = $1 AND ks.org_id = $2 AND ks.application_id = $3`,
      [fileId, orgId, appId],
    );
    if (!rows.length) throw ApiError.notFound('File not found');
    const row = rows[0];
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      status: row.status,
      chunkCount: Number(row.chunk_count ?? 0),
      sizeBytes: Number(row.size_bytes ?? 0),
      error: row.error,
      agentCount: Number(row.agent_count ?? 0),
      documents: row.documents,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

export async function recordRuntimeUsage(
  identity: RuntimeIdentity,
  entry: {
    agentId?: string | null;
    conversationId?: string | null;
    requestId?: string | null;
    provider?: string | null;
    model?: string | null;
    inputTokens?: number;
    outputTokens?: number;
    toolExecutions?: number;
    fileProcessing?: number;
    apiRequests?: number;
    durationMs?: number;
    estimatedCostUsd?: number;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const inputTokens = Math.max(0, Math.floor(entry.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(entry.outputTokens ?? 0));
  const cost =
    entry.estimatedCostUsd !== undefined
      ? entry.estimatedCostUsd
      : estimateProviderCostUsd(entry.model ?? null, inputTokens, outputTokens);
  await withTenant({ orgId: identity.workspaceId }, async (q) => {
    await q.query(
      `INSERT INTO application_usage_events
         (org_id, application_id, agent_id, conversation_id, request_id, provider, model,
          input_tokens, output_tokens, tool_executions, file_processing, api_requests, duration_ms,
          estimated_cost_usd, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        identity.workspaceId,
        identity.applicationId,
        entry.agentId ?? null,
        entry.conversationId ?? null,
        entry.requestId ?? null,
        entry.provider ?? null,
        entry.model ?? null,
        inputTokens,
        outputTokens,
        Math.max(0, Math.floor(entry.toolExecutions ?? 0)),
        Math.max(0, Math.floor(entry.fileProcessing ?? 0)),
        Math.max(0, Math.floor(entry.apiRequests ?? 0)),
        Math.max(0, Math.floor(entry.durationMs ?? 0)),
        cost,
        JSON.stringify(entry.metadata ?? {}),
      ],
    );
  });
}

export async function recordRuntimeRequest(entry: {
  orgId?: string | null;
  applicationId?: string | null;
  credentialId?: string | null;
  requestId?: string | null;
  method: string;
  path: string;
  statusCode: number;
  errorCode?: string | null;
  durationMs: number;
  ip?: string | null;
}): Promise<void> {
  try {
    await withPlatform(async (q) => {
      await q.query(
        `INSERT INTO runtime_requests
           (org_id, application_id, credential_id, request_id, method, path, status_code, error_code, duration_ms, ip)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          entry.orgId ?? null,
          entry.applicationId ?? null,
          entry.credentialId ?? null,
          entry.requestId ?? null,
          entry.method,
          entry.path.slice(0, 400),
          entry.statusCode,
          entry.errorCode ?? null,
          Math.max(0, Math.round(entry.durationMs)),
          entry.ip ?? null,
        ],
      );
    });
  } catch (error) {
    logger.warn('failed to record runtime request', { error: (error as Error).message, path: entry.path });
  }
}

export async function getRuntimeUsage(orgId: string, appId: string) {
  return withTenant({ orgId }, async (q) => {
    const app = await q.query<any>('SELECT id, name, environment, domain, status FROM client_applications WHERE id = $1 AND org_id = $2', [
      appId,
      orgId,
    ]);
    if (!app.rows.length) throw ApiError.notFound('Application not found');
    const requestStats = await q.query<any>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS last_24h,
              COUNT(*) FILTER (WHERE status_code >= 400)::int AS failed,
              COUNT(*) FILTER (WHERE status_code IN (401,403))::int AS auth_failures,
              COUNT(*) FILTER (WHERE status_code = 429)::int AS rate_limit_events,
              MAX(created_at) AS last_request_at
       FROM runtime_requests WHERE org_id = $1 AND application_id = $2`,
      [orgId, appId],
    );
    const totals = await q.query<any>(
      `SELECT COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(tool_executions), 0)::int AS tool_executions,
              COALESCE(SUM(file_processing), 0)::int AS file_processing,
              COALESCE(SUM(duration_ms), 0)::bigint AS duration_ms,
              COALESCE(SUM(estimated_cost_usd), 0)::float AS estimated_cost_usd
       FROM application_usage_events
       WHERE org_id = $1 AND application_id = $2 AND created_at >= date_trunc('month', now())`,
      [orgId, appId],
    );
    const byModel = await q.query<any>(
      `SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(model, 'unknown') AS model,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(tool_executions), 0)::int AS tool_executions,
              COALESCE(SUM(file_processing), 0)::int AS file_processing,
              COALESCE(SUM(estimated_cost_usd), 0)::float AS estimated_cost_usd
       FROM application_usage_events
       WHERE org_id = $1 AND application_id = $2 AND created_at >= date_trunc('month', now())
       GROUP BY COALESCE(provider, 'unknown'), COALESCE(model, 'unknown')
       ORDER BY estimated_cost_usd DESC, input_tokens DESC`,
      [orgId, appId],
    );
    const stat = requestStats.rows[0] ?? {};
    const total = totals.rows[0] ?? {};
    return {
      application: {
        id: app.rows[0].id,
        name: app.rows[0].name,
        environment: app.rows[0].environment,
        domain: app.rows[0].domain,
        status: app.rows[0].status,
      },
      periodStart: new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString(),
      apiRequests: Number(stat.total ?? 0),
      requestsLast24h: Number(stat.last_24h ?? 0),
      failedRequests: Number(stat.failed ?? 0),
      authFailures: Number(stat.auth_failures ?? 0),
      rateLimitEvents: Number(stat.rate_limit_events ?? 0),
      lastRequestAt: stat.last_request_at ?? null,
      inputTokens: Number(total.input_tokens ?? 0),
      outputTokens: Number(total.output_tokens ?? 0),
      totalTokens: Number(total.input_tokens ?? 0) + Number(total.output_tokens ?? 0),
      toolExecutions: Number(total.tool_executions ?? 0),
      fileProcessing: Number(total.file_processing ?? 0),
      executionDurationMs: Number(total.duration_ms ?? 0),
      estimatedProviderCostUsd: Number(total.estimated_cost_usd ?? 0),
      byModel: byModel.rows.map((row) => ({
        provider: row.provider,
        model: row.model,
        inputTokens: Number(row.input_tokens ?? 0),
        outputTokens: Number(row.output_tokens ?? 0),
        toolExecutions: Number(row.tool_executions ?? 0),
        fileProcessing: Number(row.file_processing ?? 0),
        estimatedProviderCostUsd: Number(row.estimated_cost_usd ?? 0),
      })),
    };
  });
}

/* --------------------------- owner console runtime ------------------------ */

export async function runtimeOverview() {
  return withPlatform(async (q) => {
    const summary = await q.query<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM organizations WHERE status = 'active' AND deletion_status = 'none') AS active_tenants,
         (SELECT COUNT(*)::int FROM client_applications) AS applications,
         (SELECT COUNT(*)::int FROM client_applications WHERE status = 'active') AS active_applications,
         (SELECT COUNT(*)::int FROM client_applications WHERE status = 'suspended') AS suspended_applications,
         (SELECT COUNT(*)::int FROM client_applications WHERE status = 'revoked') AS revoked_applications,
         (SELECT COUNT(*)::int FROM client_application_agents) AS agent_assignments,
         (SELECT COUNT(*)::int FROM client_application_credentials WHERE status = 'active') AS active_credentials,
         (SELECT COUNT(*)::int FROM runtime_requests) AS total_requests,
         (SELECT COUNT(*)::int FROM runtime_requests WHERE created_at >= now() - interval '24 hours') AS requests_24h,
         (SELECT COUNT(*)::int FROM runtime_requests WHERE created_at >= now() - interval '7 days') AS requests_7d,
         (SELECT COUNT(*)::int FROM runtime_requests WHERE status_code >= 400) AS failed_requests,
         (SELECT COUNT(*)::int FROM runtime_requests WHERE status_code IN (401,403)) AS auth_failures,
         (SELECT COUNT(*)::int FROM runtime_requests WHERE status_code = 429) AS rate_limit_events,
         (SELECT COUNT(*)::int FROM runtime_requests WHERE path LIKE '%/auth/token' AND status_code = 200) AS token_exchanges,
         (SELECT MAX(created_at) FROM runtime_requests) AS last_request_at,
         (SELECT COUNT(DISTINCT application_id)::int FROM runtime_requests
           WHERE application_id IS NOT NULL AND created_at >= now() - interval '24 hours') AS apps_connected_24h,
         (SELECT COALESCE(SUM(input_tokens), 0)::bigint FROM application_usage_events
           WHERE created_at >= date_trunc('month', now())) AS input_tokens_month,
         (SELECT COALESCE(SUM(output_tokens), 0)::bigint FROM application_usage_events
           WHERE created_at >= date_trunc('month', now())) AS output_tokens_month,
         (SELECT COALESCE(SUM(estimated_cost_usd), 0)::float FROM application_usage_events
           WHERE created_at >= date_trunc('month', now())) AS estimated_cost_month,
         (SELECT COALESCE(SUM(tool_executions), 0)::int FROM application_usage_events
           WHERE created_at >= date_trunc('month', now())) AS tool_executions_month,
         (SELECT COALESCE(SUM(file_processing), 0)::int FROM application_usage_events
           WHERE created_at >= date_trunc('month', now())) AS file_processing_month,
         (SELECT COALESCE(AVG(duration_ms), 0)::int FROM runtime_requests
           WHERE created_at >= now() - interval '24 hours') AS average_latency_ms`,
    );

    const applications = await q.query<any>(
      `SELECT ca.id, ca.org_id, o.name AS organization_name, o.status AS organization_status,
              ca.name, ca.slug, ca.domain, ca.environment, ca.status, ca.status_reason,
              ca.allowed_capabilities, ca.created_at, ca.updated_at, ca.revoked_at,
              u.email AS created_by_email,
              (SELECT COUNT(*)::int FROM client_application_credentials c
                WHERE c.application_id = ca.id AND c.status = 'active') AS active_credentials,
              COALESCE((
                SELECT json_agg(json_build_object('id', ag.id, 'name', ag.name, 'status', ag.status) ORDER BY ag.name)
                FROM client_application_agents caa JOIN agents ag ON ag.id = caa.agent_id
                WHERE caa.application_id = ca.id
              ), '[]'::json) AS agents,
              (SELECT COUNT(*)::int FROM runtime_requests r WHERE r.application_id = ca.id) AS request_count,
              (SELECT COUNT(*)::int FROM runtime_requests r WHERE r.application_id = ca.id
                 AND r.created_at >= now() - interval '24 hours') AS requests_24h,
              (SELECT COUNT(*)::int FROM runtime_requests r WHERE r.application_id = ca.id AND r.status_code >= 400) AS failed_requests,
              (SELECT COUNT(*)::int FROM runtime_requests r WHERE r.application_id = ca.id AND r.status_code IN (401,403)) AS auth_failures,
              (SELECT COUNT(*)::int FROM runtime_requests r WHERE r.application_id = ca.id AND r.status_code = 429) AS rate_limit_events,
              (SELECT MAX(r.created_at) FROM runtime_requests r WHERE r.application_id = ca.id) AS last_request_at,
              (SELECT COALESCE(SUM(u.input_tokens + u.output_tokens), 0)::bigint FROM application_usage_events u
                WHERE u.application_id = ca.id AND u.created_at >= date_trunc('month', now())) AS tokens_month,
              (SELECT COALESCE(SUM(u.estimated_cost_usd), 0)::float FROM application_usage_events u
                WHERE u.application_id = ca.id AND u.created_at >= date_trunc('month', now())) AS cost_month
       FROM client_applications ca
       JOIN organizations o ON o.id = ca.org_id
       LEFT JOIN users u ON u.id = ca.created_by
       ORDER BY ca.created_at DESC
       LIMIT 200`,
    );

    const credentialHistory = await q.query<any>(
      `SELECT c.id, c.application_id, a.name AS application_name, o.name AS organization_name,
              c.client_id, c.secret_prefix, c.label, c.status, c.rotated_from, c.revoked_at, c.revoked_reason,
              c.last_used_at, c.created_at,
              CASE
                WHEN c.rotated_from IS NOT NULL THEN 'rotated'
                WHEN c.revoked_reason = 'rotated' OR c.revoked_reason = 'handover' THEN 'rotated_out'
                WHEN c.revoked_at IS NOT NULL THEN 'revoked'
                ELSE 'created'
              END AS action
       FROM client_application_credentials c
       JOIN client_applications a ON a.id = c.application_id
       JOIN organizations o ON o.id = c.org_id
       ORDER BY c.created_at DESC
       LIMIT 100`,
    );

    const recentFailed = await q.query<any>(
      `SELECT r.id, r.request_id, r.method, r.path, r.status_code, r.error_code, r.duration_ms, r.created_at,
              r.application_id, a.name AS application_name, o.name AS organization_name
       FROM runtime_requests r
       LEFT JOIN client_applications a ON a.id = r.application_id
       LEFT JOIN organizations o ON o.id = r.org_id
       WHERE r.status_code >= 400
       ORDER BY r.created_at DESC
       LIMIT 30`,
    );

    const daily = await q.query<any>(
      `SELECT d::date AS day,
              COUNT(r.id)::int AS requests,
              COUNT(r.id) FILTER (WHERE r.status_code >= 400)::int AS failed,
              COUNT(r.id) FILTER (WHERE r.status_code IN (401,403))::int AS auth_failures,
              COUNT(r.id) FILTER (WHERE r.status_code = 429)::int AS rate_limit_events
       FROM generate_series(now()::date - 13, now()::date, interval '1 day') d
       LEFT JOIN runtime_requests r ON r.created_at::date = d::date
       GROUP BY d ORDER BY d`,
    );

    const byProviderModel = await q.query<any>(
      `SELECT COALESCE(provider, 'unknown') AS provider, COALESCE(model, 'unknown') AS model,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(tool_executions), 0)::int AS tool_executions,
              COALESCE(SUM(file_processing), 0)::int AS file_processing,
              COALESCE(SUM(estimated_cost_usd), 0)::float AS estimated_cost_usd
       FROM application_usage_events
       WHERE created_at >= date_trunc('month', now())
       GROUP BY COALESCE(provider, 'unknown'), COALESCE(model, 'unknown')
       ORDER BY estimated_cost_usd DESC, input_tokens DESC
       LIMIT 25`,
    );

    return {
      summary: summary.rows[0] ?? {},
      applications: applications.rows,
      credentialHistory: credentialHistory.rows,
      recentFailed: recentFailed.rows,
      daily: daily.rows,
      byProviderModel: byProviderModel.rows,
    };
  });
}

export async function revokeApplicationAsPlatform(appId: string, actorUserId: string, reason?: string) {
  return withPlatform(async (q) => {
    const app = await q.query<any>(
      'SELECT id, org_id, name, status FROM client_applications WHERE id = $1',
      [appId],
    );
    if (!app.rows.length) throw ApiError.notFound('Application not found');
    const row = app.rows[0];
    const note = reason?.trim() || 'Revoked by platform owner';
    await q.query(
      `UPDATE client_applications
         SET status = 'revoked', status_reason = $2, revoked_at = coalesce(revoked_at, now()), updated_at = now()
       WHERE id = $1`,
      [appId, note],
    );
    const revoked = await q.query(
      `UPDATE client_application_credentials
         SET status = 'revoked', revoked_at = now(), revoked_by = $2, revoked_reason = 'platform_revoked'
       WHERE application_id = $1 AND status = 'active'`,
      [appId, actorUserId],
    );
    await recordAudit(q, {
      orgId: row.org_id,
      actorUserId,
      action: 'platform.application_revoked',
      resourceType: 'client_application',
      resourceId: appId,
      metadata: { name: row.name, reason: note, revokedCredentials: revoked.rowCount ?? 0 },
    });
    return { ok: true, revokedCredentials: revoked.rowCount ?? 0 };
  });
}

export function runtimeRuntimeBaseUrl(): string {
  return `${config.appUrl.replace(/\/$/, '')}/api/v2`;
}
