import crypto from 'node:crypto';
import { dbOne, dbQuery, withTenant, type Q } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { encryptSecret, decryptSecret, randomToken, sha256 } from '../lib/crypto.js';
import { sendEmail, sendEmailForOrg, emailConfiguredForOrg, configured as emailConfigured } from '../lib/email.js';
import { requestJson } from '../lib/http.js';
import { logger } from '../lib/logger.js';
import { publicBaseUrl } from '../lib/base-url.js';
import { runAgentTurn, resumeAfterApproval, type ChatEvent } from './chat.js';
import { createConversation, resolveExternalConversation } from './conversations.js';
import { recordUsage } from './usage.js';
import { parseWhatsAppWebhook, sendWhatsAppText, verifyWhatsAppCredentials, verifyWhatsAppSignature } from './whatsapp.js';
import { tryResolveRuntimeProvider } from './configuration.js';
import {
  sendTelegramWithProvider,
  sendWhatsAppWithProvider,
  telegramBaseUrlFromRuntime,
  telegramTokenFromRuntime,
  verifyTelegramWithProvider,
  verifyWhatsAppWithProvider,
  whatsAppCredentialsFromRuntime,
} from './configuration-adapters.js';

export const DELIVERY_CHANNELS = ['link', 'whatsapp', 'telegram', 'widget'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

export const DELIVERY_CHANNEL_LABELS: Record<DeliveryChannel, string> = {
  link: 'Private agent link',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  widget: 'Website widget',
};

const ACCESS_MODES = ['public', 'password', 'otp', 'magic_link', 'account', 'invite'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];

const APPROVAL_TTL_MINUTES = 15;
const LINK_SESSION_DAYS = 14;

function baseUrl() {
  return publicBaseUrl();
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(password, parts[1]!, 64);
  const expected = Buffer.from(parts[2]!, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

/* ------------------------------- Clients -------------------------------- */

export async function listClients(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT c.*,
              (SELECT COUNT(*)::int FROM agent_deployments d WHERE d.client_id = c.id) AS deployment_count,
              (SELECT COUNT(*)::int FROM client_identities i WHERE i.client_id = c.id) AS identity_count
       FROM clients c WHERE c.org_id = $1 ORDER BY c.created_at DESC`,
      [orgId],
    );
    return rows.map(mapClient);
  });
}

function mapClient(row: any) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    contactEmail: row.contact_email,
    contactPhone: row.contact_phone,
    status: row.status,
    deploymentCount: Number(row.deployment_count ?? 0),
    identityCount: Number(row.identity_count ?? 0),
    createdAt: row.created_at,
  };
}

export async function createClient(
  orgId: string,
  userId: string,
  input: { name: string; type?: string; contactEmail?: string | null; contactPhone?: string | null },
) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<any>(
      `INSERT INTO clients (org_id, name, type, contact_email, contact_phone, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [orgId, input.name.trim().slice(0, 160), input.type ?? 'business', input.contactEmail ?? null, input.contactPhone ?? null, userId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'client.created',
      resourceType: 'client',
      resourceId: rows[0]!.id,
      metadata: { name: input.name },
    });
    return mapClient(rows[0]);
  });
}

export async function updateClient(
  orgId: string,
  userId: string,
  clientId: string,
  patch: { name?: string; type?: string; contactEmail?: string | null; contactPhone?: string | null; status?: string },
) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<any>(
      `UPDATE clients SET name = COALESCE($3, name), type = COALESCE($4, type),
         contact_email = COALESCE($5, contact_email), contact_phone = COALESCE($6, contact_phone),
         status = COALESCE($7, status), updated_at = now()
       WHERE id = $1 AND org_id = $2 RETURNING *`,
      [clientId, orgId, patch.name ?? null, patch.type ?? null, patch.contactEmail ?? null, patch.contactPhone ?? null, patch.status ?? null],
    );
    if (!rows.length) throw ApiError.notFound('Client not found');
    // Suspending a client immediately stops every channel of every deployment.
    if (patch.status && patch.status !== 'active') {
      await q.query(
        `UPDATE agent_access_channels SET status = 'disabled', updated_at = now()
         WHERE org_id = $1 AND deployment_id IN (SELECT id FROM agent_deployments WHERE client_id = $2 AND org_id = $1)`,
        [orgId, clientId],
      );
    }
    await recordAudit(q, { orgId, actorUserId: userId, action: 'client.updated', resourceType: 'client', resourceId: clientId });
    return mapClient(rows[0]);
  });
}

export async function getClient(orgId: string, clientId: string) {
  return withTenant({ orgId }, async (q) => {
    const client = (await q.query<any>('SELECT * FROM clients WHERE id = $1 AND org_id = $2', [clientId, orgId])).rows[0];
    if (!client) throw ApiError.notFound('Client not found');
    const identities = await q.query<any>(
      `SELECT i.*, COALESCE(
         json_agg(json_build_object('channel', ci.channel, 'externalId', ci.external_id,
                                    'verified', ci.verified, 'method', ci.verification_method))
         FILTER (WHERE ci.id IS NOT NULL), '[]') AS links
       FROM client_identities i LEFT JOIN channel_identities ci ON ci.identity_id = i.id
       WHERE i.client_id = $1 GROUP BY i.id ORDER BY i.created_at`,
      [clientId],
    );
    const deployments = await q.query<any>(
      `SELECT d.id, d.name, d.status, d.agent_id, a.name AS agent_name
       FROM agent_deployments d JOIN agents a ON a.id = d.agent_id WHERE d.client_id = $1 ORDER BY d.created_at DESC`,
      [clientId],
    );
    return {
      ...mapClient(client),
      identities: identities.rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        email: row.email,
        status: row.status,
        links: row.links,
        createdAt: row.created_at,
      })),
      deployments: deployments.rows.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        agentId: row.agent_id,
        agentName: row.agent_name,
      })),
    };
  });
}

export async function createClientIdentity(
  orgId: string,
  clientId: string,
  input: { displayName?: string | null; email?: string | null },
) {
  return withTenant({ orgId }, async (q) => {
    const client = await q.query('SELECT id FROM clients WHERE id = $1 AND org_id = $2', [clientId, orgId]);
    if (!client.rows.length) throw ApiError.notFound('Client not found');
    const { rows } = await q.query<any>(
      `INSERT INTO client_identities (org_id, client_id, display_name, email) VALUES ($1,$2,$3,$4) RETURNING *`,
      [orgId, clientId, input.displayName ?? null, input.email?.toLowerCase() ?? null],
    );
    return rows[0];
  });
}

export async function linkChannelIdentity(
  orgId: string,
  userId: string,
  identityId: string,
  channel: DeliveryChannel,
  externalId: string,
) {
  const clean = externalId.trim().slice(0, 200);
  if (!clean) throw ApiError.badRequest('The channel identifier is required');
  return withTenant({ orgId, userId }, async (q) => {
    const identity = await q.query('SELECT id FROM client_identities WHERE id = $1 AND org_id = $2', [identityId, orgId]);
    if (!identity.rows.length) throw ApiError.notFound('Identity not found');
    try {
      const { rows } = await q.query<any>(
        `INSERT INTO channel_identities (org_id, identity_id, channel, external_id, verified, verification_method, verified_at)
         VALUES ($1,$2,$3,$4,true,'owner_verified',now()) RETURNING *`,
        [orgId, identityId, channel, clean],
      );
      await recordAudit(q, {
        orgId,
        actorUserId: userId,
        action: 'identity.linked',
        resourceType: 'client_identity',
        resourceId: identityId,
        metadata: { channel },
      });
      return rows[0];
    } catch (error: any) {
      if (String(error?.message ?? '').includes('duplicate key')) {
        throw ApiError.conflict('That channel identifier is already linked to an identity');
      }
      throw error;
    }
  });
}

export async function listIdentityLinks(orgId: string, clientId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT ci.id, ci.identity_id, ci.channel, ci.external_id, ci.verified, ci.verification_method, ci.created_at
       FROM channel_identities ci JOIN client_identities i ON i.id = ci.identity_id
       WHERE i.client_id = $1 ORDER BY ci.created_at`,
      [clientId],
    );
    return rows;
  });
}

export async function unlinkChannelIdentity(orgId: string, userId: string, linkId: string) {
  await withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM channel_identities WHERE id = $1 AND org_id = $2', [linkId, orgId]);
    if (!rowCount) throw ApiError.notFound('Identity link not found');
  });
  return { ok: true };
}

/* ----------------------------- Deployments ------------------------------ */

async function agentSnapshot(orgId: string, agentId: string) {
  return withTenant({ orgId }, async (q) => {
    const agent = await q.query<any>('SELECT * FROM agents WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [agentId, orgId]);
    if (!agent.rows.length) throw ApiError.notFound('Agent not found');
    const tools = await q.query<any>('SELECT tool_id, enabled FROM agent_tools WHERE agent_id = $1', [agentId]);
    const row = agent.rows[0];
    return {
      agent: {
        id: row.id,
        name: row.name,
        description: row.description,
        instructions: row.instructions,
        ai_provider_id: row.ai_provider_id,
        ai_model: row.ai_model,
        temperature: row.temperature,
        max_tokens: row.max_tokens,
        top_p: row.top_p,
        memory_mode: row.memory_mode,
        memory_config: row.memory_config,
        permissions: row.permissions,
        status: row.status,
      },
      tools: tools.rows.map((tool: any) => ({ toolId: tool.tool_id, enabled: tool.enabled })),
      capturedAt: new Date().toISOString(),
    };
  });
}

export async function createDeployment(
  orgId: string,
  userId: string,
  input: { clientId: string; agentId: string; name?: string; settings?: Record<string, any> },
) {
  const snapshot = await agentSnapshot(orgId, input.agentId);
  return withTenant({ orgId, userId }, async (q) => {
    const client = await q.query('SELECT id FROM clients WHERE id = $1 AND org_id = $2', [input.clientId, orgId]);
    if (!client.rows.length) throw ApiError.notFound('Client not found');
    const { rows } = await q.query<any>(
      `INSERT INTO agent_deployments (org_id, client_id, agent_id, name, settings, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [orgId, input.clientId, input.agentId, input.name ?? snapshot.agent.name, JSON.stringify(input.settings ?? {}), userId],
    );
    const deploymentId = rows[0]!.id;
    const version = await q.query<any>(
      `INSERT INTO agent_deployment_versions (org_id, deployment_id, version, snapshot, status, created_by)
       VALUES ($1,$2,1,$3,'draft',$4) RETURNING id`,
      [orgId, deploymentId, JSON.stringify(snapshot), userId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.deployment_created',
      resourceType: 'agent_deployment',
      resourceId: deploymentId,
      metadata: { agentId: input.agentId, clientId: input.clientId },
    });
    return { id: deploymentId, versionId: version.rows[0]!.id, version: 1 };
  });
}

export async function listDeployments(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT d.*, c.name AS client_name, c.status AS client_status, a.name AS agent_name, a.avatar_color,
              (SELECT COUNT(*)::int FROM agent_access_channels ch WHERE ch.deployment_id = d.id) AS channel_count,
              (SELECT COUNT(*)::int FROM channel_messages m WHERE m.deployment_id = d.id AND m.created_at >= now() - interval '7 days') AS messages_7d,
              (SELECT COUNT(*)::int FROM conversations cv WHERE cv.agent_id = d.agent_id) AS conversation_count
       FROM agent_deployments d
       JOIN clients c ON c.id = d.client_id
       JOIN agents a ON a.id = d.agent_id
       WHERE d.org_id = $1 ORDER BY d.created_at DESC`,
      [orgId],
    );
    const channels = await q.query<any>(
      `SELECT id, deployment_id, channel, status, public_key, access_mode, last_error, last_activity_at, allowed_domains, config
       FROM agent_access_channels WHERE org_id = $1 ORDER BY created_at`,
      [orgId],
    );
    const byDeployment = new Map<string, any[]>();
    for (const channel of channels.rows) {
      const list = byDeployment.get(channel.deployment_id) ?? [];
      list.push(mapChannel(channel));
      byDeployment.set(channel.deployment_id, list);
    }
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      agentId: row.agent_id,
      agentName: row.agent_name,
      avatarColor: row.avatar_color,
      clientId: row.client_id,
      clientName: row.client_name,
      clientStatus: row.client_status,
      settings: row.settings,
      channelCount: Number(row.channel_count ?? 0),
      messages7d: Number(row.messages_7d ?? 0),
      conversationCount: Number(row.conversation_count ?? 0),
      channels: byDeployment.get(row.id) ?? [],
      createdAt: row.created_at,
    }));
  });
}

function mapChannel(row: any) {
  return {
    id: row.id,
    deploymentId: row.deployment_id,
    channel: row.channel,
    status: row.status,
    publicKey: row.public_key,
    accessMode: row.access_mode,
    allowedDomains: row.allowed_domains ?? [],
    lastError: row.last_error,
    lastActivityAt: row.last_activity_at,
    config: publicChannelConfig(row.channel, row.config ?? {}),
    publicUrl: publicChannelUrl(row),
  };
}

/** Channel config is never returned raw: tokens and secrets stay server side. */
function publicChannelConfig(channel: string, raw: Record<string, any>) {
  if (channel === 'telegram') {
    return { botUsername: raw.bot_username ?? null, webhookRegistered: Boolean(raw.webhook_url) };
  }
  if (channel === 'whatsapp') {
    return {
      phoneNumberId: raw.phone_number_id ?? null,
      wabaId: raw.waba_id ?? null,
      displayPhoneNumber: raw.display_phone_number ?? null,
      verifiedName: raw.verified_name ?? null,
      graphVersion: raw.graph_version ?? null,
    };
  }
  if (channel === 'widget') {
    return { position: raw.position ?? 'right', accent: raw.accent ?? null, label: raw.label ?? 'Chat with us', greeting: raw.greeting ?? null };
  }
  return { greeting: raw.greeting ?? null, themeColor: raw.theme_color ?? null };
}

function publicChannelUrl(row: any) {
  const base = baseUrl();
  if (row.channel === 'link') return `${base}/a/${row.public_key}`;
  if (row.channel === 'widget') return `${base}/embed/${row.public_key}`;
  if (row.channel === 'telegram' && row.config?.bot_username) return `https://t.me/${String(row.config.bot_username).replace(/^@/, '')}`;
  return null;
}

export async function getDeployment(orgId: string, deploymentId: string) {
  return withTenant({ orgId }, async (q) => {
    const deployment = await q.query<any>(
      `SELECT d.*, c.name AS client_name, c.status AS client_status, a.name AS agent_name, a.avatar_color
       FROM agent_deployments d JOIN clients c ON c.id = d.client_id JOIN agents a ON a.id = d.agent_id
       WHERE d.id = $1 AND d.org_id = $2`,
      [deploymentId, orgId],
    );
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    const row = deployment.rows[0];
    const channels = await q.query<any>('SELECT * FROM agent_access_channels WHERE deployment_id = $1 ORDER BY created_at', [deploymentId]);
    const versions = await q.query<any>(
      `SELECT id, version, status, published_at, created_at FROM agent_deployment_versions
       WHERE deployment_id = $1 ORDER BY version DESC`,
      [deploymentId],
    );
    const usage = await q.query<any>(
      `SELECT ch.channel, COUNT(*)::int AS messages, MAX(m.created_at) AS last_message
       FROM channel_messages m JOIN agent_access_channels ch ON ch.id = m.channel_id
       WHERE m.deployment_id = $1 GROUP BY ch.channel`,
      [deploymentId],
    );
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      agentId: row.agent_id,
      agentName: row.agent_name,
      avatarColor: row.avatar_color,
      clientId: row.client_id,
      clientName: row.client_name,
      clientStatus: row.client_status,
      settings: row.settings,
      publishedVersionId: row.published_version_id,
      channels: channels.rows.map(mapChannel),
      versions: versions.rows.map((version) => ({
        id: version.id,
        version: version.version,
        status: version.status,
        publishedAt: version.published_at,
        createdAt: version.created_at,
      })),
      usage: usage.rows,
      createdAt: row.created_at,
    };
  });
}

export async function updateDeployment(
  orgId: string,
  userId: string,
  deploymentId: string,
  patch: { name?: string; settings?: Record<string, any> },
) {
  await withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE agent_deployments SET name = COALESCE($3, name),
         settings = COALESCE($4, settings), updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [deploymentId, orgId, patch.name ?? null, patch.settings ? JSON.stringify(patch.settings) : null],
    );
    if (!rowCount) throw ApiError.notFound('Deployment not found');
    await recordAudit(q, { orgId, actorUserId: userId, action: 'delivery.deployment_updated', resourceType: 'agent_deployment', resourceId: deploymentId });
  });
  return { ok: true };
}

export async function publishDeployment(orgId: string, userId: string, deploymentId: string) {
  const deployment = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    return rows[0] ?? null;
  });
  if (!deployment) throw ApiError.notFound('Deployment not found');
  if (deployment.status === 'archived') throw ApiError.badRequest('Archived deployments cannot be published');
  const snapshot = await agentSnapshot(orgId, deployment.agent_id);
  return withTenant({ orgId, userId }, async (q) => {
    const latest = await q.query<any>(
      `SELECT id, version, status FROM agent_deployment_versions
       WHERE deployment_id = $1 ORDER BY version DESC LIMIT 1`,
      [deploymentId],
    );
    const draft = latest.rows[0];
    let version: number;
    let versionId: string;
    if (draft && draft.status === 'draft' && !deployment.published_version_id) {
      // The first publish promotes the initial draft instead of creating a
      // second identical version.
      version = Number(draft.version);
      versionId = String(draft.id);
      await q.query(
        `UPDATE agent_deployment_versions SET snapshot = $2, status = 'published', created_by = $3, published_at = now()
         WHERE id = $1`,
        [draft.id, JSON.stringify(snapshot), userId],
      );
    } else {
      const next = await q.query<{ version: number }>(
        'SELECT COALESCE(MAX(version), 0) + 1 AS version FROM agent_deployment_versions WHERE deployment_id = $1',
        [deploymentId],
      );
      version = Number(next.rows[0]?.version ?? 1);
      await q.query(
        `UPDATE agent_deployment_versions SET status = 'superseded' WHERE deployment_id = $1 AND status = 'published'`,
        [deploymentId],
      );
      const inserted = await q.query<any>(
        `INSERT INTO agent_deployment_versions (org_id, deployment_id, version, snapshot, status, created_by, published_at)
         VALUES ($1,$2,$3,$4,'published',$5,now()) RETURNING id`,
        [orgId, deploymentId, version, JSON.stringify(snapshot), userId],
      );
      versionId = String(inserted.rows[0]!.id);
    }
    await q.query(
      `UPDATE agent_deployments SET published_version_id = $3, status = 'active', updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [deploymentId, orgId, versionId],
    );
    await q.query(
      `UPDATE agent_access_channels SET status = CASE WHEN status = 'disabled' THEN status ELSE 'active' END, updated_at = now()
       WHERE deployment_id = $1`,
      [deploymentId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.deployment_published',
      resourceType: 'agent_deployment',
      resourceId: deploymentId,
      metadata: { version },
    });
    return { ok: true, version, versionId };
  });
}

export async function setDeploymentStatus(
  orgId: string,
  userId: string,
  deploymentId: string,
  status: 'active' | 'paused' | 'suspended' | 'archived',
) {
  return withTenant({ orgId, userId }, async (q) => {
    const deployment = await q.query<any>('SELECT * FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    if (status === 'active' && !deployment.rows[0].published_version_id) {
      throw ApiError.badRequest('Publish this deployment before activating it');
    }
    await q.query('UPDATE agent_deployments SET status = $3, updated_at = now() WHERE id = $1 AND org_id = $2', [deploymentId, orgId, status]);
    const channelStatus = status === 'active' ? 'active' : 'disabled';
    await q.query(
      `UPDATE agent_access_channels SET status = $2, updated_at = now()
       WHERE deployment_id = $1 AND ($2 = 'active' OR status <> 'pending')`,
      [deploymentId, channelStatus],
    );
    if (status !== 'active') {
      await q.query(
        `UPDATE client_access_sessions SET revoked_at = now()
         WHERE channel_id IN (SELECT id FROM agent_access_channels WHERE deployment_id = $1) AND revoked_at IS NULL`,
        [deploymentId],
      );
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: `delivery.deployment_${status}`,
      resourceType: 'agent_deployment',
      resourceId: deploymentId,
    });
    return { ok: true, status };
  });
}

export async function rollbackDeployment(orgId: string, userId: string, deploymentId: string, versionId: string) {
  const version = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      'SELECT * FROM agent_deployment_versions WHERE id = $1 AND deployment_id = $2 AND org_id = $3',
      [versionId, deploymentId, orgId],
    );
    return rows[0] ?? null;
  });
  if (!version) throw ApiError.notFound('Deployment version not found');
  const snapshot = version.snapshot as any;
  return withTenant({ orgId, userId }, async (q) => {
    const deployment = await q.query<any>('SELECT agent_id FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    // Rollback restores agent configuration only. Conversations, channel links,
    // connected accounts and browser sessions are not touched.
    await q.query(
      `UPDATE agents SET instructions = $3, ai_provider_id = $4, ai_model = $5, temperature = $6,
         max_tokens = $7, top_p = $8, memory_mode = $9, memory_config = $10, permissions = $11, updated_at = now()
       WHERE id = $1 AND org_id = $2`,
      [
        deployment.rows[0].agent_id,
        orgId,
        snapshot?.agent?.instructions ?? '',
        snapshot?.agent?.ai_provider_id ?? null,
        snapshot?.agent?.ai_model ?? null,
        snapshot?.agent?.temperature ?? 0.7,
        snapshot?.agent?.max_tokens ?? 1024,
        snapshot?.agent?.top_p ?? 1,
        snapshot?.agent?.memory_mode ?? 'conversation',
        JSON.stringify(snapshot?.agent?.memory_config ?? {}),
        JSON.stringify(snapshot?.agent?.permissions ?? {}),
      ],
    );
    await q.query('UPDATE agent_deployment_versions SET status = $2 WHERE deployment_id = $1 AND status = $2', [deploymentId, 'published']);
    await q.query('UPDATE agent_deployment_versions SET status = $3 WHERE id = $1 AND deployment_id = $2', [versionId, deploymentId, 'published']);
    await q.query('UPDATE agent_deployments SET published_version_id = $2, updated_at = now() WHERE id = $1', [deploymentId, versionId]);
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.deployment_rolled_back',
      resourceType: 'agent_deployment',
      resourceId: deploymentId,
      metadata: { version: version.version },
    });
    return { ok: true, version: version.version };
  });
}

/* --------------------------- Access channels ---------------------------- */

export async function createAccessChannel(
  orgId: string,
  userId: string,
  deploymentId: string,
  input: {
    channel: DeliveryChannel;
    accessMode?: AccessMode;
    password?: string;
    allowedDomains?: string[];
    config?: Record<string, any>;
  },
) {
  if (!DELIVERY_CHANNELS.includes(input.channel)) throw ApiError.badRequest('Unsupported delivery channel');
  if (input.channel === 'telegram' || input.channel === 'whatsapp') {
    throw ApiError.badRequest(`Use the ${input.channel} connection endpoint to connect a real account`);
  }
  if (input.accessMode && !ACCESS_MODES.includes(input.accessMode)) throw ApiError.badRequest('Unsupported access mode');
  const accessMode = input.accessMode ?? (input.channel === 'widget' ? 'public' : 'invite');
  if ((accessMode === 'password' || accessMode === 'invite') && !input.password) {
    throw ApiError.badRequest('Set a password for this access mode');
  }
  if (accessMode === 'public' && input.channel === 'link') {
    // Public links are allowed only for deliberately public agents. The caller
    // must pass settings.publicAgent = true to make that intent explicit.
    const allowed = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query<any>('SELECT settings FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
      return Boolean(rows[0]?.settings?.publicAgent);
    });
    if (!allowed) {
      throw ApiError.badRequest('Set the deployment setting publicAgent=true before creating a public link');
    }
  }
  const domains = (input.allowedDomains ?? []).map(normalizeDomain).filter(Boolean);
  return withTenant({ orgId, userId }, async (q) => {
    const deployment = await q.query<any>('SELECT * FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    const publicKey = randomToken(24).replace(/[-_]/g, '');
    const { rows } = await q.query<any>(
      `INSERT INTO agent_access_channels
         (org_id, deployment_id, channel, status, public_key, access_mode, password_hash, allowed_domains, config)
       VALUES ($1,$2,$3,'pending',$4,$5,$6,$7,$8)
       ON CONFLICT (deployment_id, channel) DO UPDATE SET
         access_mode = EXCLUDED.access_mode, password_hash = EXCLUDED.password_hash,
         allowed_domains = EXCLUDED.allowed_domains, config = EXCLUDED.config,
         status = 'active', last_error = NULL, updated_at = now()
       RETURNING *`,
      [
        orgId,
        deploymentId,
        input.channel,
        publicKey,
        accessMode,
        input.password ? hashPassword(input.password) : null,
        domains,
        JSON.stringify(input.config ?? {}),
      ],
    );
    const channel = rows[0]!;
    if (channel.status === 'pending') {
      await q.query(`UPDATE agent_access_channels SET status = 'active' WHERE id = $1`, [channel.id]);
      channel.status = 'active';
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.channel_created',
      resourceType: 'agent_access_channel',
      resourceId: channel.id,
      metadata: { channel: input.channel, accessMode },
    });
    return mapChannel(channel);
  });
}

export function normalizeDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

export async function updateAccessChannel(
  orgId: string,
  userId: string,
  channelId: string,
  patch: {
    status?: 'active' | 'disabled';
    accessMode?: AccessMode;
    password?: string;
    allowedDomains?: string[];
    config?: Record<string, any>;
  },
) {
  return withTenant({ orgId, userId }, async (q) => {
    const existing = await q.query<any>('SELECT * FROM agent_access_channels WHERE id = $1 AND org_id = $2', [channelId, orgId]);
    if (!existing.rows.length) throw ApiError.notFound('Channel not found');
    const row = existing.rows[0];
    if (row.channel === 'whatsapp' || row.channel === 'telegram') {
      if (patch.accessMode || patch.password !== undefined) {
        throw ApiError.badRequest('Provider channels use sender identity, not link access modes');
      }
    }
    const { rows } = await q.query<any>(
      `UPDATE agent_access_channels SET
         status = COALESCE($3, status),
         access_mode = COALESCE($4, access_mode),
         password_hash = COALESCE($5, password_hash),
         allowed_domains = COALESCE($6, allowed_domains),
         config = COALESCE($7, config),
         updated_at = now()
       WHERE id = $1 AND org_id = $2 RETURNING *`,
      [
        channelId,
        orgId,
        patch.status ?? null,
        patch.accessMode ?? null,
        patch.password ? hashPassword(patch.password) : null,
        patch.allowedDomains ? patch.allowedDomains.map(normalizeDomain).filter(Boolean) : null,
        patch.config ? JSON.stringify({ ...(row.config ?? {}), ...patch.config }) : null,
      ],
    );
    if (patch.status === 'disabled') {
      await q.query('UPDATE client_access_sessions SET revoked_at = now() WHERE channel_id = $1 AND revoked_at IS NULL', [channelId]);
    }
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.channel_updated',
      resourceType: 'agent_access_channel',
      resourceId: channelId,
    });
    return mapChannel(rows[0]);
  });
}

export async function revokeAccessChannel(orgId: string, userId: string, channelId: string) {
  return updateAccessChannel(orgId, userId, channelId, { status: 'disabled' });
}

export async function listChannelSessions(orgId: string, channelId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, identity_id, expires_at, revoked_at, created_at, last_seen_at
       FROM client_access_sessions WHERE channel_id = $1 AND org_id = $2 ORDER BY created_at DESC LIMIT 100`,
      [channelId, orgId],
    );
    return rows;
  });
}

export async function revokeChannelSession(orgId: string, userId: string, sessionId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      'UPDATE client_access_sessions SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL',
      [sessionId, orgId],
    );
    if (!rowCount) throw ApiError.notFound('Session not found');
    return { ok: true };
  });
}

/* -------------------------- Provider channels --------------------------- */

export async function connectWhatsAppChannel(
  orgId: string,
  userId: string,
  deploymentId: string,
  input: {
    phoneNumberId?: string;
    wabaId?: string;
    accessToken?: string;
    appSecret?: string;
    verifyToken?: string;
    graphVersion?: string;
    useConfiguredProvider?: boolean;
  },
) {
  const hasInline = Boolean(input.phoneNumberId?.trim() || input.accessToken?.trim() || input.appSecret?.trim());
  const useConfigured = input.useConfiguredProvider === true || !hasInline;
  let credentials: { phoneNumberId: string; wabaId: string | null; accessToken: string; appSecret: string; verifyToken: string };
  let verified: { displayPhoneNumber?: string | null; verifiedName?: string | null };
  let configuredProvider: { id: string; name: string } | null = null;
  let channelVerifyTokenGenerated: string | null = null;
  if (useConfigured) {
    const runtime = await tryResolveRuntimeProvider(orgId, 'whatsapp');
    if (!runtime) {
      throw ApiError.badRequest('No operational WhatsApp provider is configured. Add and test one in Service configuration, or enter WhatsApp credentials.');
    }
    const runtimeCredentials = whatsAppCredentialsFromRuntime(runtime);
    if (runtime.adapter === 'meta_cloud') {
      try {
        const result = await verifyWhatsAppWithProvider(runtime);
        verified = { displayPhoneNumber: result.displayPhoneNumber, verifiedName: result.verifiedName };
      } catch (error) {
        throw ApiError.badRequest(`WhatsApp verification failed: ${(error as Error).message}`);
      }
    } else {
      // Custom REST gateways have no standard verification endpoint. The provider
      // already passed its real connection test before it could become operational.
      verified = { displayPhoneNumber: null, verifiedName: runtime.name };
    }
    let verifyToken = runtimeCredentials.verifyToken;
    if (!verifyToken) {
      verifyToken = randomToken(24).replace(/[-_]/g, '');
      channelVerifyTokenGenerated = verifyToken;
    }
    credentials = {
      phoneNumberId: runtimeCredentials.phoneNumberId || runtime.config.phoneNumberId || '',
      wabaId: runtimeCredentials.wabaId,
      accessToken: runtimeCredentials.accessToken,
      appSecret: runtimeCredentials.appSecret,
      verifyToken,
    };
    configuredProvider = { id: runtime.id, name: runtime.name };
  } else {
    credentials = {
      phoneNumberId: input.phoneNumberId!.trim(),
      wabaId: input.wabaId?.trim() || null,
      accessToken: input.accessToken!.trim(),
      appSecret: input.appSecret!.trim(),
      verifyToken: input.verifyToken?.trim() || randomToken(24).replace(/[-_]/g, ''),
    };
    if (!credentials.phoneNumberId || !credentials.accessToken || !credentials.appSecret) {
      throw ApiError.badRequest('phoneNumberId, accessToken and appSecret are required');
    }
    const checked = await verifyWhatsAppCredentials(credentials);
    if (!checked.ok) {
      // Store nothing when Meta rejects the credentials. The dashboard shows the
      // real provider error instead of a fake "connected" state.
      throw ApiError.badRequest(`WhatsApp verification failed: ${checked.error}`);
    }
    verified = { displayPhoneNumber: checked.displayPhoneNumber, verifiedName: checked.verifiedName };
  }
  return withTenant({ orgId, userId }, async (q) => {
    const deployment = await q.query<any>('SELECT id FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    const publicKey = randomToken(24).replace(/[-_]/g, '');
    // Configured provider mode keeps no API token in the channel row unless a
    // channel-specific webhook verify token had to be generated.
    const secretEnc = configuredProvider
      ? channelVerifyTokenGenerated
        ? encryptSecret(JSON.stringify({ verifyToken: channelVerifyTokenGenerated }))
        : null
      : encryptSecret(
          JSON.stringify({
            accessToken: credentials.accessToken,
            appSecret: credentials.appSecret,
            verifyToken: credentials.verifyToken,
          }),
        );
    const { rows } = await q.query<any>(
      `INSERT INTO agent_access_channels
         (org_id, deployment_id, channel, status, public_key, access_mode, secret_enc, config)
       VALUES ($1,$2,'whatsapp','active',$3,'account',$4,$5)
       ON CONFLICT (deployment_id, channel) DO UPDATE SET
         status = 'active', secret_enc = EXCLUDED.secret_enc, config = EXCLUDED.config,
         last_error = NULL, updated_at = now()
       RETURNING *`,
      [
        orgId,
        deploymentId,
        publicKey,
        secretEnc,
        JSON.stringify({
          phone_number_id: credentials.phoneNumberId,
          waba_id: credentials.wabaId,
          display_phone_number: verified.displayPhoneNumber ?? null,
          verified_name: verified.verifiedName ?? null,
          graph_version: input.graphVersion ?? 'v21.0',
          configured_mode: Boolean(configuredProvider),
          configured_provider_id: configuredProvider?.id ?? null,
          configured_provider_name: configuredProvider?.name ?? null,
        }),
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.whatsapp_connected',
      resourceType: 'agent_access_channel',
      resourceId: rows[0]!.id,
      metadata: { phoneNumberId: credentials.phoneNumberId, configuredProvider: configuredProvider?.id ?? null },
    });
    const channel = rows[0]!;
    return {
      ...mapChannel(channel),
      webhookUrl: `${baseUrl()}/api/public/delivery/whatsapp/${channel.public_key}`,
      verifyToken: credentials.verifyToken,
    };
  });
}

export async function connectTelegramChannel(
  orgId: string,
  userId: string,
  deploymentId: string,
  botToken?: string,
) {
  let token = botToken?.trim() || '';
  const configuredRuntime = token ? null : await tryResolveRuntimeProvider(orgId, 'telegram');
  let apiBase = 'https://api.telegram.org';
  let username: string | undefined;
  if (configuredRuntime) {
    if (configuredRuntime.adapter !== 'bot_api') {
      throw ApiError.badRequest('The configured Telegram provider must use the Telegram Bot API adapter for delivery channels.');
    }
    token = telegramTokenFromRuntime(configuredRuntime);
    if (!token) throw ApiError.badRequest('The configured Telegram provider has no bot token.');
    apiBase = telegramBaseUrlFromRuntime(configuredRuntime);
    try {
      const bot = await verifyTelegramWithProvider(configuredRuntime);
      username = bot.username ?? undefined;
    } catch (error) {
      throw ApiError.badRequest(`Telegram rejected the configured bot: ${(error as Error).message}`);
    }
  } else {
    if (!token) {
      throw ApiError.badRequest('Bot token is required. Enter a bot token or configure and test a Telegram provider in Service configuration.');
    }
    const me = await requestJson(`https://api.telegram.org/bot${token}/getMe`, { timeoutMs: 15_000 });
    if (!me.ok || !me.data?.ok) {
      throw ApiError.badRequest(`Telegram rejected the bot token: ${me.data?.description ?? `HTTP ${me.status}`}`);
    }
    username = me.data?.result?.username as string | undefined;
  }
  const webhookSecret = randomToken(24).replace(/[-_]/g, '');
  const result = await withTenant({ orgId, userId }, async (q) => {
    const deployment = await q.query<any>('SELECT id FROM agent_deployments WHERE id = $1 AND org_id = $2', [deploymentId, orgId]);
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    const publicKey = randomToken(24).replace(/[-_]/g, '');
    const { rows } = await q.query<any>(
      `INSERT INTO agent_access_channels
         (org_id, deployment_id, channel, status, public_key, access_mode, secret_enc, config)
       VALUES ($1,$2,'telegram','pending',$3,'account',$4,$5)
       ON CONFLICT (deployment_id, channel) DO UPDATE SET
         status = 'pending', secret_enc = EXCLUDED.secret_enc, config = EXCLUDED.config,
         last_error = NULL, updated_at = now()
       RETURNING *`,
      [
        orgId,
        deploymentId,
        publicKey,
        configuredRuntime ? null : encryptSecret(token),
        JSON.stringify({
          bot_username: username ?? null,
          webhook_secret: webhookSecret,
          configured_mode: Boolean(configuredRuntime),
          configured_provider_id: configuredRuntime?.id ?? null,
          configured_provider_name: configuredRuntime?.name ?? null,
        }),
      ],
    );
    return rows[0]!;
  });
  const webhookUrl = `${baseUrl()}/api/public/delivery/telegram/${result.public_key}`;
  const registration = await requestJson(`${apiBase}/bot${token}/setWebhook`, {
    method: 'POST',
    body: { url: webhookUrl, secret_token: webhookSecret, allowed_updates: ['message', 'edited_message'] },
    timeoutMs: 15_000,
  });
  const registered = Boolean(registration.data?.ok);
  const error = registered ? null : (registration.data?.description ?? `HTTP ${registration.status}`);
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE agent_access_channels SET status = $2, last_error = $3, updated_at = now()
       WHERE id = $1`,
      [result.id, registered ? 'active' : 'error', error],
    );
  });
  await withTenant({ orgId, userId }, async (q) => {
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.telegram_connected',
      resourceType: 'agent_access_channel',
      resourceId: result.id,
      metadata: { username, webhookRegistered: registered },
    });
  });
  return {
    channel: { ...mapChannel(result), status: registered ? 'active' : 'error', lastError: error },
    webhookUrl,
    webhookRegistered: registered,
    webhookError: error,
    botUsername: username ?? null,
  };
}

/* ------------------------- Public link + access -------------------------- */

export interface ResolvedChannel {
  id: string;
  orgId: string;
  deploymentId: string;
  deploymentName: string;
  deploymentStatus: string;
  agentId: string;
  agentName: string;
  agentDescription: string | null;
  avatarColor: string;
  clientId: string;
  clientName: string;
  clientStatus: string;
  channel: DeliveryChannel;
  status: string;
  publicKey: string;
  accessMode: AccessMode;
  passwordHash: string | null;
  allowedDomains: string[];
  config: Record<string, any>;
  secretEnc: string | null;
  settings: Record<string, any>;
}

export async function resolveChannelByKey(key: string): Promise<ResolvedChannel | null> {
  return resolveChannelRow('ch.public_key = $1', [key]);
}

async function resolveChannelRow(where: string, params: unknown[]): Promise<ResolvedChannel | null> {
  const row = await dbOne<any>(
    `SELECT ch.*, d.name AS deployment_name, d.status AS deployment_status, d.settings,
            d.agent_id, a.name AS agent_name, a.description AS agent_description, a.avatar_color,
            c.id AS client_id, c.name AS client_name, c.status AS client_status
     FROM agent_access_channels ch
     JOIN agent_deployments d ON d.id = ch.deployment_id
     JOIN clients c ON c.id = d.client_id
     JOIN agents a ON a.id = d.agent_id
     WHERE ${where} AND a.deleted_at IS NULL`,
    params,
  );
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    deploymentId: row.deployment_id,
    deploymentName: row.deployment_name,
    deploymentStatus: row.deployment_status,
    agentId: row.agent_id,
    agentName: row.agent_name,
    agentDescription: row.agent_description,
    avatarColor: row.avatar_color,
    clientId: row.client_id,
    clientName: row.client_name,
    clientStatus: row.client_status,
    channel: row.channel,
    status: row.status,
    publicKey: row.public_key,
    accessMode: row.access_mode,
    passwordHash: row.password_hash,
    allowedDomains: row.allowed_domains ?? [],
    config: row.config ?? {},
    secretEnc: row.secret_enc,
    settings: row.settings ?? {},
  };
}

export function channelIsUsable(channel: ResolvedChannel): { ok: boolean; reason?: string } {
  if (channel.status !== 'active') return { ok: false, reason: 'This channel is not active' };
  if (channel.deploymentStatus !== 'active') return { ok: false, reason: 'This agent is not active' };
  if (channel.clientStatus !== 'active') return { ok: false, reason: 'This account is suspended' };
  return { ok: true };
}

/** The public description of a channel: no secrets, no internal ids. */
export function publicChannelView(channel: ResolvedChannel) {
  return {
    channel: channel.channel,
    accessMode: channel.accessMode,
    agent: {
      name: channel.agentName,
      description: channel.agentDescription,
      avatarColor: channel.avatarColor,
    },
    clientName: channel.clientName,
    greeting: channel.config.greeting ?? channel.settings.welcomeMessage ?? 'Hi! How can I help you today?',
    title: channel.deploymentName,
    accent: channel.config.accent ?? channel.config.theme_color ?? channel.avatarColor,
    widget: channel.channel === 'widget'
      ? { position: channel.config.position ?? 'right', label: channel.config.label ?? 'Chat with us' }
      : null,
  };
}

export async function verifyLinkPassword(channel: ResolvedChannel, password: string): Promise<boolean> {
  return verifyPassword(password ?? '', channel.passwordHash);
}

export async function createLinkSession(
  channel: ResolvedChannel,
  input: { identityId?: string | null; userAgent?: string | null; ttlDays?: number },
) {
  const token = randomToken(32).replace(/[-_]/g, '');
  const expiresAt = new Date(Date.now() + (input.ttlDays ?? LINK_SESSION_DAYS) * 86_400_000);
  await withTenant({ orgId: channel.orgId }, async (q) => {
    await q.query(
      `INSERT INTO client_access_sessions (org_id, channel_id, identity_id, token_hash, expires_at, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [channel.orgId, channel.id, input.identityId ?? null, sha256(token), expiresAt, input.userAgent ?? null],
    );
  });
  return { token, expiresAt };
}

export async function resolveLinkSession(token: string, channelId: string) {
  if (!token) return null;
  const row = await dbOne<any>(
    `SELECT s.*, i.client_id AS identity_client_id, i.display_name AS identity_name
     FROM client_access_sessions s LEFT JOIN client_identities i ON i.id = s.identity_id
     WHERE s.token_hash = $1 AND s.channel_id = $2`,
    [sha256(token), channelId],
  );
  if (!row) return null;
  if (row.revoked_at) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  await withTenant({ orgId: row.org_id }, async (q) => {
    await q.query('UPDATE client_access_sessions SET last_seen_at = now() WHERE id = $1', [row.id]);
  });
  return {
    sessionId: row.id as string,
    identityId: row.identity_id as string | null,
    conversationId: row.conversation_id as string | null,
  };
}

export async function requestLinkOtp(channel: ResolvedChannel, email: string) {
  const clean = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw ApiError.badRequest('Enter a valid email address');
  const code = String(crypto.randomInt(100000, 999999));
  await withTenant({ orgId: channel.orgId }, async (q) => {
    // Invalidate older codes for the same address before issuing a new one.
    await q.query('UPDATE client_access_otps SET consumed_at = now() WHERE channel_id = $1 AND email = $2 AND consumed_at IS NULL', [channel.id, clean]);
    await q.query(
      `INSERT INTO client_access_otps (org_id, channel_id, email, code_hash, expires_at)
       VALUES ($1,$2,$3,$4, now() + interval '10 minutes')`,
      [channel.orgId, channel.id, clean, sha256(`${channel.id}:${code}`)],
    );
  });
  const delivery = await sendEmailForOrg(channel.orgId, {
    to: clean,
    subject: `Your ${channel.agentName} sign-in code`,
    html: `<p>Your sign-in code is <strong>${code}</strong>.</p><p>It expires in 10 minutes.</p>`,
  });
  return {
    sent: delivery.status === 'sent',
    emailConfigured: await emailConfiguredForOrg(channel.orgId),
    reason: delivery.status === 'sent' ? null : (delivery as any).reason ?? 'Email provider is not configured',
    expiresInMinutes: 10,
  };
}

export async function verifyLinkOtp(channel: ResolvedChannel, email: string, code: string) {
  const clean = email.trim().toLowerCase();
  return withTenant({ orgId: channel.orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT * FROM client_access_otps
       WHERE channel_id = $1 AND email = $2 AND consumed_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1`,
      [channel.id, clean],
    );
    const otp = rows[0];
    if (!otp) throw ApiError.badRequest('That code has expired. Request a new one.');
    if (Number(otp.attempts) >= 5) throw ApiError.forbidden('Too many attempts. Request a new code.', 'otp_too_many_attempts');
    if (otp.code_hash !== sha256(`${channel.id}:${code.trim()}`)) {
      await q.query('UPDATE client_access_otps SET attempts = attempts + 1 WHERE id = $1', [otp.id]);
      throw ApiError.badRequest('That code is not correct');
    }
    await q.query('UPDATE client_access_otps SET consumed_at = now() WHERE id = $1', [otp.id]);
    // Find or create the client identity for this verified email, then bind the
    // email as a verified channel identity so it is reusable.
    let identity = (
      await q.query<any>('SELECT * FROM client_identities WHERE client_id = $1 AND lower(email) = $2', [channel.clientId, clean])
    ).rows[0];
    if (!identity) {
      identity = (
        await q.query<any>(
          `INSERT INTO client_identities (org_id, client_id, display_name, email) VALUES ($1,$2,$3,$4) RETURNING *`,
          [channel.orgId, channel.clientId, clean, clean],
        )
      ).rows[0];
    }
    await q.query(
      `INSERT INTO channel_identities (org_id, identity_id, channel, external_id, verified, verification_method, verified_at)
       VALUES ($1,$2,$3,$4,true,'email_otp',now())
       ON CONFLICT (channel, external_id) DO NOTHING`,
      [channel.orgId, identity.id, channel.channel, `email:${clean}`],
    );
    return { identityId: identity.id as string, email: clean };
  });
}

/* ----------------------------- Onboarding ------------------------------- */

export async function createOnboardingInvite(
  orgId: string,
  userId: string,
  deploymentId: string,
  input: { email?: string | null; expiresInDays?: number },
) {
  const token = randomToken(32).replace(/[-_]/g, '');
  const expiresAt = new Date(Date.now() + Math.min(Math.max(input.expiresInDays ?? 7, 1), 30) * 86_400_000);
  const row = await withTenant({ orgId, userId }, async (q) => {
    const deployment = await q.query<any>(
      'SELECT id, client_id FROM agent_deployments WHERE id = $1 AND org_id = $2',
      [deploymentId, orgId],
    );
    if (!deployment.rows.length) throw ApiError.notFound('Deployment not found');
    const { rows } = await q.query<any>(
      `INSERT INTO client_onboarding_sessions (org_id, deployment_id, client_id, token_hash, email, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, expires_at`,
      [orgId, deploymentId, deployment.rows[0].client_id, sha256(token), input.email?.toLowerCase() ?? null, expiresAt],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'delivery.invite_created',
      resourceType: 'agent_deployment',
      resourceId: deploymentId,
    });
    return rows[0];
  });
  return {
    id: row.id,
    token,
    url: `${baseUrl()}/onboard/${token}`,
    expiresAt: row.expires_at,
  };
}

export async function getOnboardingByToken(token: string) {
  const row = await dbOne<any>(
    `SELECT s.*, d.name AS deployment_name, d.status AS deployment_status, d.settings,
            a.name AS agent_name, a.description AS agent_description, a.avatar_color,
            c.name AS client_name, c.status AS client_status
     FROM client_onboarding_sessions s
     JOIN agent_deployments d ON d.id = s.deployment_id
     JOIN clients c ON c.id = s.client_id
     JOIN agents a ON a.id = d.agent_id
     WHERE s.token_hash = $1`,
    [sha256(token)],
  );
  if (!row) return null;
  if (row.status === 'revoked') return { ...row, usable: false, reason: 'This invitation was revoked' };
  if (new Date(row.expires_at).getTime() < Date.now()) return { ...row, usable: false, reason: 'This invitation has expired' };
  if (row.status === 'completed') return { ...row, usable: false, reason: 'Setup is already complete' };
  return { ...row, usable: true, reason: null };
}

export async function verifyOnboarding(
  token: string,
  input: { email?: string | null; code?: string | null },
) {
  const session = await getOnboardingByToken(token);
  if (!session) throw ApiError.notFound('This invitation is not valid');
  if (!session.usable) throw ApiError.badRequest(session.reason);
  const email = (input.email ?? session.email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw ApiError.badRequest('Enter a valid email address');
  let emailVerified = false;
  if (input.code) {
    // Verify the email code through the same OTP store used by link sign-in.
    const row = await dbOne<any>(
      `SELECT * FROM client_access_otps WHERE email = $1 AND consumed_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1`,
      [email],
    );
    if (row && row.code_hash === sha256(`${row.channel_id}:${input.code.trim()}`)) {
      await withTenant({ orgId: session.org_id }, async (q) => {
        await q.query('UPDATE client_access_otps SET consumed_at = now() WHERE id = $1', [row.id]);
      });
      emailVerified = true;
    }
  }
  const identityId = await withTenant({ orgId: session.org_id }, async (q) => {
    let identity = (await q.query<any>('SELECT * FROM client_identities WHERE client_id = $1 AND lower(email) = $2', [session.client_id, email])).rows[0];
    if (!identity) {
      identity = (
        await q.query<any>(
          `INSERT INTO client_identities (org_id, client_id, display_name, email) VALUES ($1,$2,$3,$4) RETURNING *`,
          [session.org_id, session.client_id, email, email],
        )
      ).rows[0];
    }
    await q.query(
      `UPDATE client_onboarding_sessions SET identity_id = $2, email = $3, status = 'verified' WHERE id = $1`,
      [session.id, identity.id, email],
    );
    return identity.id as string;
  });
  return {
    ok: true,
    identityId,
    email,
    emailVerified,
    // Honest: without a mail provider the invite token is the only proof of
    // possession, so email ownership is not verified.
    emailVerificationSkipped: !(await emailConfiguredForOrg(session.org_id)),
  };
}

export async function completeOnboarding(token: string) {
  const session = await getOnboardingByToken(token);
  if (!session) throw ApiError.notFound('This invitation is not valid');
  if (!session.usable) throw ApiError.badRequest(session.reason);
  if (!session.identity_id) throw ApiError.badRequest('Verify your email first');
  const channel = await withTenant({ orgId: session.org_id }, async (q) => {
    await q.query(`UPDATE client_onboarding_sessions SET status = 'completed' WHERE id = $1`, [session.id]);
    let row = (
      await q.query<any>(`SELECT * FROM agent_access_channels WHERE deployment_id = $1 AND channel = 'link'`, [session.deployment_id])
    ).rows[0];
    if (!row) {
      row = (
        await q.query<any>(
          `INSERT INTO agent_access_channels (org_id, deployment_id, channel, status, public_key, access_mode, password_hash)
           VALUES ($1,$2,'link','active',$3,'invite',$4) RETURNING *`,
          [session.org_id, session.deployment_id, randomToken(24).replace(/[-_]/g, ''), hashPassword(randomToken(12))],
        )
      ).rows[0];
    }
    return row;
  });
  return {
    ok: true,
    channelKey: channel.public_key as string,
    linkUrl: `${baseUrl()}/a/${channel.public_key}`,
  };
}

export async function listOnboardingInvites(orgId: string, deploymentId?: string) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 's.org_id = $1';
    if (deploymentId) {
      params.push(deploymentId);
      where += ' AND s.deployment_id = $2';
    }
    const { rows } = await q.query<any>(
      `SELECT s.id, s.deployment_id, s.email, s.status, s.expires_at, s.created_at, c.name AS client_name
       FROM client_onboarding_sessions s JOIN clients c ON c.id = s.client_id
       WHERE ${where} ORDER BY s.created_at DESC LIMIT 100`,
      params,
    );
    return rows.map((row) => ({
      id: row.id,
      deploymentId: row.deployment_id,
      clientName: row.client_name,
      email: row.email,
      status: new Date(row.expires_at).getTime() < Date.now() && row.status !== 'completed' ? 'expired' : row.status,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }));
  });
}

export async function revokeOnboardingInvite(orgId: string, userId: string, inviteId: string) {
  await withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(`UPDATE client_onboarding_sessions SET status = 'revoked' WHERE id = $1 AND org_id = $2`, [inviteId, orgId]);
    if (!rowCount) throw ApiError.notFound('Invitation not found');
  });
  return { ok: true };
}

/* --------------------------- Central gateway ---------------------------- */

export interface InboundResult {
  ok: boolean;
  conversationId: string | null;
  reply: string | null;
  approvalRequired: boolean;
  identityId: string | null;
  verified: boolean;
  deduped?: boolean;
  error?: string;
}

async function resolveSender(channel: ResolvedChannel, externalId: string) {
  if (!externalId) return null;
  const row = await dbOne<any>(
    `SELECT ci.*, i.client_id, i.status AS identity_status
     FROM channel_identities ci JOIN client_identities i ON i.id = ci.identity_id
     WHERE ci.channel = $1 AND ci.external_id = $2 AND ci.verified = true`,
    [channel.channel, externalId],
  );
  if (!row) return null;
  if (row.identity_status !== 'active') return null;
  return { identityId: row.identity_id as string, clientId: row.client_id as string };
}

/**
 * The one entry point every channel uses. It resolves the deployment, the
 * verified identity, the conversation and then calls the existing Lumo agent
 * runtime. It never runs a second agent engine and never grants tools to an
 * unverified sender.
 */
export async function handleInboundDeliveryMessage(input: {
  channel: ResolvedChannel;
  externalId: string;
  text: string;
  providerMessageId?: string | null;
  displayName?: string | null;
  /** Set when the channel itself proved the sender (session, Telegram id, WhatsApp number). */
  identityId?: string | null;
  /** A conversation the caller already verified belongs to this channel. */
  conversationId?: string | null;
}): Promise<InboundResult> {
  const channel = input.channel;
  const usable = channelIsUsable(channel);
  if (!usable.ok) throw ApiError.badRequest(usable.reason ?? 'Channel is unavailable');
  const text = input.text.trim();
  if (!text) throw ApiError.badRequest('Message is empty');
  if (text.length > 4000) throw ApiError.badRequest('Message is too long (4000 characters maximum)');

  let sender = input.identityId ? { identityId: input.identityId, clientId: channel.clientId } : await resolveSender(channel, input.externalId);
  const verified = Boolean(sender);

  // Approvals are accepted only from a verified identity and only for the same
  // deployment, so an unrelated sender cannot approve someone else's action.
  const approvalMatch = /^(approve|reject)\s+([a-f0-9]{8})/i.exec(text);
  if (approvalMatch) {
    if (!sender) {
      return { ok: true, conversationId: null, reply: 'Verify your account before approving actions.', approvalRequired: false, identityId: null, verified: false };
    }
    const decision = approvalMatch[1]!.toLowerCase() === 'approve';
    const short = approvalMatch[2]!.toLowerCase();
    const approval = await dbOne<any>(
      `SELECT * FROM delivery_approvals WHERE deployment_id = $1 AND status = 'pending'
         AND lower(left(replace(id::text, '-', ''), 8)) = $2 ORDER BY created_at DESC LIMIT 1`,
      [channel.deploymentId, short],
    );
    if (!approval) {
      return { ok: true, conversationId: null, reply: 'I could not find a pending approval with that code.', approvalRequired: false, identityId: sender.identityId, verified: true };
    }
    if (approval.identity_id && approval.identity_id !== sender.identityId) {
      return { ok: true, conversationId: null, reply: 'That approval belongs to another user.', approvalRequired: false, identityId: sender.identityId, verified: true };
    }
    if (new Date(approval.expires_at).getTime() < Date.now()) {
      await dbQuery(`UPDATE delivery_approvals SET status = 'expired' WHERE id = $1`, [approval.id]);
      return { ok: true, conversationId: null, reply: 'That approval has expired. Ask again if you still want to do it.', approvalRequired: false, identityId: sender.identityId, verified: true };
    }
    const outcome = await resumeAfterApproval(channel.orgId, approval.execution_id, decision, null);
    await dbQuery(
      `UPDATE delivery_approvals SET status = $2, decided_at = now(), decided_via = $3 WHERE id = $1`,
      [approval.id, decision ? 'approved' : 'rejected', channel.channel],
    );
    return {
      ok: true,
      conversationId: approval.conversation_id,
      reply: outcome.message,
      approvalRequired: false,
      identityId: sender.identityId,
      verified: true,
    };
  }

  // Idempotency: the same provider message id never runs twice.
  if (input.providerMessageId) {
    const existing = await dbOne<{ id: string }>(
      `SELECT id FROM channel_messages WHERE channel_id = $1 AND provider_message_id = $2 AND direction = 'in'`,
      [channel.id, input.providerMessageId],
    );
    if (existing) {
      return { ok: true, conversationId: null, reply: null, approvalRequired: false, identityId: sender?.identityId ?? null, verified, deduped: true };
    }
  }

  // Conversation continuity: a verified identity may share one conversation
  // across channels. Unverified senders are always isolated per channel.
  const share = channel.settings?.shareConversationsAcrossChannels === true;
  const externalRef = share && sender
    ? `identity:${sender.identityId}`
    : `${channel.channel}:${channel.id}:${input.externalId}`;
  const conversationId = input.conversationId ?? (await resolveExternalConversation(
    channel.orgId,
    channel.agentId,
    channel.channel === 'whatsapp' ? 'whatsapp' : channel.channel,
    externalRef,
    `${channel.channel} · ${input.displayName ?? sender?.identityId ?? input.externalId}`,
  ));

  await withTenant({ orgId: channel.orgId }, async (q) => {
    try {
      await q.query(
        `INSERT INTO channel_messages (org_id, deployment_id, channel_id, identity_id, conversation_id, direction, provider_message_id, body, status)
         VALUES ($1,$2,$3,$4,$5,'in',$6,$7,'received')`,
        [channel.orgId, channel.deploymentId, channel.id, sender?.identityId ?? null, conversationId, input.providerMessageId ?? null, text],
      );
    } catch (error: any) {
      if (!String(error?.message ?? '').includes('duplicate key')) throw error;
    }
  });

  let events: ChatEvent[] = [];
  let reply = '';
  try {
    const result = await runAgentTurn({
      orgId: channel.orgId,
      agentId: channel.agentId,
      conversationId,
      userId: null,
      channel: channel.channel,
      userMessage: text,
      // Unverified senders get no tools. They can chat, but they cannot reach
      // Gmail, calendars, browser sessions or private files.
      allowedToolKeys: verified ? undefined : [],
    });
    reply = result.text;
    events = result.events;
  } catch (error) {
    const message = (error as Error).message;
    await withTenant({ orgId: channel.orgId }, async (q) => {
      await q.query(
        `INSERT INTO channel_messages (org_id, deployment_id, channel_id, identity_id, conversation_id, direction, body, status, error)
         VALUES ($1,$2,$3,$4,$5,'out',$6,'failed',$7)`,
        [channel.orgId, channel.deploymentId, channel.id, sender?.identityId ?? null, conversationId, '', message.slice(0, 500)],
      );
    });
    return { ok: false, conversationId, reply: null, approvalRequired: false, identityId: sender?.identityId ?? null, verified, error: message };
  }

  // The runtime reports some failures as an event instead of a throw. Never
  // turn that into a successful empty reply.
  const runtimeError = events.find((event) => event.type === 'error') as Extract<ChatEvent, { type: 'error' }> | undefined;
  if (runtimeError) {
    await withTenant({ orgId: channel.orgId }, async (q) => {
      await q.query(
        `INSERT INTO channel_messages (org_id, deployment_id, channel_id, identity_id, conversation_id, direction, body, status, error)
         VALUES ($1,$2,$3,$4,$5,'out','','failed',$6)`,
        [channel.orgId, channel.deploymentId, channel.id, sender?.identityId ?? null, conversationId, runtimeError.message.slice(0, 500)],
      );
    });
    return { ok: false, conversationId, reply: null, approvalRequired: false, identityId: sender?.identityId ?? null, verified, error: runtimeError.message };
  }

  const approvals = events.filter((event) => event.type === 'approval_required') as Extract<ChatEvent, { type: 'approval_required' }>[];
  if (approvals.length) {
    const lines: string[] = [];
    for (const approval of approvals) {
      const short = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const { rows } = await withTenant({ orgId: channel.orgId }, async (q) =>
        q.query<any>(
          `INSERT INTO delivery_approvals (org_id, deployment_id, channel_id, conversation_id, identity_id, execution_id, action, params, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '${APPROVAL_TTL_MINUTES} minutes') RETURNING id`,
          [
            channel.orgId,
            channel.deploymentId,
            channel.id,
            conversationId,
            sender?.identityId ?? null,
            approval.executionId,
            approval.tool,
            JSON.stringify(safeJson(approval.arguments)),
          ],
        ),
      );
      const id = String(rows[0]!.id);
      lines.push(`Approve with: APPROVE ${id.replace(/-/g, '').slice(0, 8)}`);
      lines.push(`Reject with: REJECT ${id.replace(/-/g, '').slice(0, 8)}`);
    }
    reply = `${reply.trim()}\n\n${lines.join('\n')}`.trim();
  }

  if (!reply.trim()) {
    // An empty model reply is a failure, never a quiet success.
    const message = 'The agent returned an empty reply. Check the AI provider and model configured for this agent.';
    await withTenant({ orgId: channel.orgId }, async (q) => {
      await q.query(
        `INSERT INTO channel_messages (org_id, deployment_id, channel_id, identity_id, conversation_id, direction, body, status, error)
         VALUES ($1,$2,$3,$4,$5,'out','','failed',$6)`,
        [channel.orgId, channel.deploymentId, channel.id, sender?.identityId ?? null, conversationId, message],
      );
    });
    return { ok: false, conversationId, reply: null, approvalRequired: false, identityId: sender?.identityId ?? null, verified, error: message };
  }

  await withTenant({ orgId: channel.orgId }, async (q) => {
    await q.query('UPDATE agent_access_channels SET last_activity_at = now(), last_error = NULL WHERE id = $1', [channel.id]);
    // Metered once per inbound message, whatever internal services it crosses.
    await recordUsage(q, {
      orgId: channel.orgId,
      agentId: channel.agentId,
      kind: 'channel_message',
      quantity: 1,
      metadata: { channel: channel.channel, deploymentId: channel.deploymentId },
    });
  });

  return {
    ok: true,
    conversationId,
    reply: reply.trim() || null,
    approvalRequired: approvals.length > 0,
    identityId: sender?.identityId ?? null,
    verified,
  };
}

function safeJson(raw: string) {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return { raw: String(raw).slice(0, 500) };
  }
}

export async function recordOutboundMessage(input: {
  channel: ResolvedChannel;
  conversationId: string | null;
  identityId: string | null;
  body: string;
  providerMessageId?: string | null;
  status: 'sent' | 'failed' | 'queued' | 'delivered';
  error?: string | null;
}) {
  await withTenant({ orgId: input.channel.orgId }, async (q) => {
    await q.query(
      `INSERT INTO channel_messages (org_id, deployment_id, channel_id, identity_id, conversation_id, direction, provider_message_id, body, status, error)
       VALUES ($1,$2,$3,$4,$5,'out',$6,$7,$8,$9)`,
      [
        input.channel.orgId,
        input.channel.deploymentId,
        input.channel.id,
        input.identityId,
        input.conversationId,
        input.providerMessageId ?? null,
        input.body.slice(0, 4000),
        input.status,
        input.error ?? null,
      ],
    );
  });
}

/* ---------------------------- WhatsApp route ---------------------------- */

export async function readWhatsAppCredentials(channel: ResolvedChannel) {
  if (channel.config?.configured_mode) {
    const runtime = await tryResolveRuntimeProvider(channel.orgId, 'whatsapp');
    if (!runtime) throw ApiError.badRequest('The configured WhatsApp provider for this channel is not operational.');
    const runtimeCredentials = whatsAppCredentialsFromRuntime(runtime);
    let verifyToken = runtimeCredentials.verifyToken;
    if (!verifyToken && channel.secretEnc) {
      try {
        verifyToken = String(JSON.parse(decryptSecret(channel.secretEnc)).verifyToken ?? '');
      } catch {
        verifyToken = '';
      }
    }
    if (!runtimeCredentials.phoneNumberId || !runtimeCredentials.accessToken || !runtimeCredentials.appSecret) {
      throw ApiError.badRequest('The configured WhatsApp provider is incomplete.');
    }
    return {
      phoneNumberId: runtimeCredentials.phoneNumberId,
      wabaId: runtimeCredentials.wabaId,
      accessToken: runtimeCredentials.accessToken,
      appSecret: runtimeCredentials.appSecret,
      verifyToken,
    };
  }
  if (!channel.secretEnc) throw ApiError.badRequest('WhatsApp is not connected for this channel');
  const parsed = JSON.parse(decryptSecret(channel.secretEnc));
  return {
    phoneNumberId: channel.config.phone_number_id as string,
    wabaId: channel.config.waba_id as string | null,
    accessToken: parsed.accessToken as string,
    appSecret: parsed.appSecret as string,
    verifyToken: parsed.verifyToken as string,
  };
}

export async function handleWhatsAppWebhook(
  publicKey: string,
  rawBody: Buffer | string,
  signature: unknown,
  payload: any,
) {
  const channel = await resolveChannelByKey(publicKey);
  if (!channel || channel.channel !== 'whatsapp') throw ApiError.notFound('Unknown WhatsApp webhook');
  const credentials = await readWhatsAppCredentials(channel);
  const signatureValid = verifyWhatsAppSignature(credentials.appSecret, rawBody, signature);
  const inbound = parseWhatsAppWebhook(payload);
  const eventId = inbound[0]?.eventId ?? `raw:${sha256(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')).slice(0, 32)}`;
  const event = await withTenant({ orgId: channel.orgId }, async (q) => {
    try {
      const { rows } = await q.query<any>(
        `INSERT INTO channel_webhook_events (org_id, channel_id, event_id, signature_valid)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [channel.orgId, channel.id, eventId, signatureValid],
      );
      return { id: rows[0]!.id as string, replayed: false };
    } catch (error: any) {
      if (String(error?.message ?? '').includes('duplicate key')) return { id: null, replayed: true };
      throw error;
    }
  });
  if (event.replayed) return { ok: true, ignored: 'duplicate_event' };
  if (!signatureValid) {
    await withTenant({ orgId: channel.orgId }, async (q) => {
      await q.query(`UPDATE channel_webhook_events SET error = 'invalid_signature' WHERE id = $1`, [event.id]);
    });
    throw ApiError.forbidden('Invalid WhatsApp webhook signature.', 'webhook_signature_invalid');
  }
  if (!inbound.length) {
    await withTenant({ orgId: channel.orgId }, async (q) => {
      await q.query('UPDATE channel_webhook_events SET processed_at = now() WHERE id = $1', [event.id]);
    });
    return { ok: true, ignored: 'no_inbound_message' };
  }

  const results: any[] = [];
  for (const message of inbound) {
    if (!message.text) {
      // Delivery status updates: record them against the outbound message.
      for (const status of message.statuses) {
        await withTenant({ orgId: channel.orgId }, async (q) => {
          await q.query(
            `UPDATE channel_messages SET status = $2, error = COALESCE($3, error)
             WHERE channel_id = $1 AND provider_message_id = $4 AND direction = 'out'`,
            [channel.id, status.status === 'failed' ? 'failed' : status.status === 'read' || status.status === 'delivered' ? 'delivered' : 'sent', status.error, status.providerMessageId],
          );
        });
      }
      continue;
    }
    if (message.phoneNumberId && message.phoneNumberId !== credentials.phoneNumberId) continue;
    try {
      const result = await handleInboundDeliveryMessage({
        channel,
        externalId: message.from,
        text: message.text,
        providerMessageId: message.providerMessageId,
        displayName: message.displayName,
      });
      if (result.reply) {
        let sent: { ok: boolean; providerMessageId?: string | null; error?: string };
        if (channel.config?.configured_mode) {
          const runtime = await tryResolveRuntimeProvider(channel.orgId, 'whatsapp');
          if (!runtime) throw new Error('The configured WhatsApp provider is not operational');
          sent = await sendWhatsAppWithProvider(runtime, message.from, result.reply);
        } else {
          sent = await sendWhatsAppText(credentials, message.from, result.reply);
        }
        await recordOutboundMessage({
          channel,
          conversationId: result.conversationId,
          identityId: result.identityId,
          body: result.reply,
          providerMessageId: sent.providerMessageId ?? null,
          status: sent.ok ? 'sent' : 'failed',
          error: sent.ok ? null : sent.error ?? null,
        });
        if (!sent.ok) {
          await withTenant({ orgId: channel.orgId }, async (q) => {
            await q.query('UPDATE agent_access_channels SET last_error = $2 WHERE id = $1', [channel.id, sent.error ?? 'send failed']);
          });
        }
      }
      results.push(result);
    } catch (error) {
      logger.warn('whatsapp inbound failed', { channelId: channel.id, error: (error as Error).message });
      results.push({ ok: false, error: (error as Error).message });
    }
  }
  await withTenant({ orgId: channel.orgId }, async (q) => {
    await q.query('UPDATE channel_webhook_events SET processed_at = now() WHERE id = $1', [event.id]);
  });
  return { ok: true, processed: results.length };
}

/* ---------------------------- Telegram route ---------------------------- */

export async function handleDeliveryTelegramWebhook(publicKey: string, secret: unknown, update: any) {
  const channel = await resolveChannelByKey(publicKey);
  if (!channel || channel.channel !== 'telegram') throw ApiError.notFound('Unknown Telegram webhook');
  const configuredMode = Boolean(channel.config?.configured_mode);
  let telegramToken: string;
  let telegramApiBase = 'https://api.telegram.org';
  if (configuredMode) {
    const runtime = await tryResolveRuntimeProvider(channel.orgId, 'telegram');
    if (!runtime) throw ApiError.badRequest('The configured Telegram provider for this channel is not operational.');
    telegramToken = telegramTokenFromRuntime(runtime);
    telegramApiBase = telegramBaseUrlFromRuntime(runtime);
    if (!telegramToken) throw ApiError.badRequest('The configured Telegram provider has no bot token.');
  } else {
    if (!channel.secretEnc) throw ApiError.badRequest('Telegram bot token is missing');
    telegramToken = decryptSecret(channel.secretEnc);
  }
  const expected = channel.config.webhook_secret;
  if (typeof secret !== 'string' || !expected || secret !== expected) {
    throw ApiError.forbidden('Invalid Telegram webhook secret.', 'webhook_secret_invalid');
  }
  const usable = channelIsUsable(channel);
  if (!usable.ok) return { ok: true, ignored: usable.reason };
  const message = update?.message ?? update?.edited_message;
  if (!message) return { ok: true, ignored: 'no_message' };
  const text: string | undefined = message?.text ?? message?.caption;
  if (!text) return { ok: true, ignored: 'unsupported_content' };
  const externalId = String(message?.from?.id ?? '');
  const updateId = update?.update_id;

  // Replay protection for provider retries.
  await withTenant({ orgId: channel.orgId }, async (q) => {
    try {
      await q.query(
        `INSERT INTO channel_webhook_events (org_id, channel_id, event_id, signature_valid, processed_at)
         VALUES ($1,$2,$3,true,now())`,
        [channel.orgId, channel.id, updateId != null ? `update:${updateId}` : `msg:${message.message_id}`],
      );
    } catch (error: any) {
      if (String(error?.message ?? '').includes('duplicate key')) throw ApiError.conflict('Duplicate update');
      throw error;
    }
  });

  const result = await handleInboundDeliveryMessage({
    channel,
    externalId,
    text,
    providerMessageId: message.message_id != null ? `tg:${message.message_id}` : null,
    displayName: [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ') || null,
  });
  if (result.reply) {
    let providerMessageId: string | null = null;
    let sendError: string | null = null;
    let sentOk = false;
    if (configuredMode) {
      const runtime = await tryResolveRuntimeProvider(channel.orgId, 'telegram');
      if (!runtime) throw ApiError.badRequest('The configured Telegram provider is not operational');
      const sent = await sendTelegramWithProvider(runtime, String(message.chat?.id ?? externalId), result.reply);
      sentOk = sent.ok;
      providerMessageId = sent.providerMessageId ?? null;
      sendError = sent.ok ? null : (sent.error ?? 'Telegram send failed');
    } else {
      const response = await requestJson(`${telegramApiBase}/bot${telegramToken}/sendMessage`, {
        method: 'POST',
        body: { chat_id: String(message.chat?.id ?? externalId), text: result.reply.slice(0, 4000) },
        timeoutMs: 20_000,
      });
      sentOk = Boolean(response.data?.ok);
      providerMessageId = String(response.data?.result?.message_id ?? '') || null;
      sendError = sentOk ? null : (response.data?.description ?? `HTTP ${response.status}`);
    }
    await recordOutboundMessage({
      channel,
      conversationId: result.conversationId,
      identityId: result.identityId,
      body: result.reply,
      providerMessageId,
      status: sentOk ? 'sent' : 'failed',
      error: sendError,
    });
  }
  return { ok: result.ok, approvalRequired: result.approvalRequired };
}

/* ------------------------------ Reporting ------------------------------- */

export async function deliveryStats(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM agent_deployments WHERE org_id = $1 AND status <> 'archived') AS deployments,
         (SELECT COUNT(*)::int FROM agent_deployments WHERE org_id = $1 AND status = 'active') AS active,
         (SELECT COUNT(*)::int FROM agent_deployments WHERE org_id = $1 AND status = 'paused') AS paused,
         (SELECT COUNT(*)::int FROM agent_deployments WHERE org_id = $1 AND status = 'suspended') AS suspended,
         (SELECT COUNT(*)::int FROM clients WHERE org_id = $1 AND status <> 'archived') AS clients,
         (SELECT COUNT(*)::int FROM agent_access_channels WHERE org_id = $1 AND status = 'active') AS active_channels,
         (SELECT COUNT(*)::int FROM agent_access_channels WHERE org_id = $1 AND channel = 'link' AND status = 'active') AS links,
         (SELECT COUNT(*)::int FROM agent_access_channels WHERE org_id = $1 AND channel = 'whatsapp' AND status = 'active') AS whatsapp,
         (SELECT COUNT(*)::int FROM agent_access_channels WHERE org_id = $1 AND channel = 'telegram' AND status = 'active') AS telegram,
         (SELECT COUNT(*)::int FROM agent_access_channels WHERE org_id = $1 AND channel = 'widget' AND status = 'active') AS widgets,
         (SELECT COUNT(*)::int FROM channel_messages WHERE org_id = $1 AND created_at >= now() - interval '7 days') AS messages_7d,
         (SELECT COUNT(*)::int FROM delivery_approvals WHERE org_id = $1 AND status = 'pending') AS pending_approvals`,
      [orgId],
    );
    return rows[0];
  });
}

export async function listDeliveryActivity(orgId: string, options: { deploymentId?: string; limit?: number } = {}) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'm.org_id = $1';
    if (options.deploymentId) {
      params.push(options.deploymentId);
      where += ' AND m.deployment_id = $2';
    }
    params.push(Math.min(Math.max(options.limit ?? 50, 1), 200));
    const { rows } = await q.query<any>(
      `SELECT m.id, m.channel_id, ch.channel, m.direction, m.body, m.status, m.error, m.created_at,
              d.name AS deployment_name, i.display_name AS identity_name
       FROM channel_messages m
       JOIN agent_access_channels ch ON ch.id = m.channel_id
       JOIN agent_deployments d ON d.id = m.deployment_id
       LEFT JOIN client_identities i ON i.id = m.identity_id
       WHERE ${where} ORDER BY m.created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows;
  });
}

export async function listApprovals(orgId: string, options: { status?: string; deploymentId?: string } = {}) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'a.org_id = $1';
    if (options.status) {
      params.push(options.status);
      where += ` AND a.status = $${params.length}`;
    }
    if (options.deploymentId) {
      params.push(options.deploymentId);
      where += ` AND a.deployment_id = $${params.length}`;
    }
    const { rows } = await q.query<any>(
      `SELECT a.*, ch.channel, i.display_name AS identity_name, d.name AS deployment_name
       FROM delivery_approvals a
       LEFT JOIN agent_access_channels ch ON ch.id = a.channel_id
       LEFT JOIN client_identities i ON i.id = a.identity_id
       JOIN agent_deployments d ON d.id = a.deployment_id
       WHERE ${where} ORDER BY a.created_at DESC LIMIT 100`,
      params,
    );
    return rows.map((row) => ({
      id: row.id,
      deploymentId: row.deployment_id,
      deploymentName: row.deployment_name,
      channel: row.channel,
      identityName: row.identity_name,
      action: row.action,
      params: row.params,
      status: new Date(row.expires_at).getTime() < Date.now() && row.status === 'pending' ? 'expired' : row.status,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }));
  });
}

export async function decideApproval(
  orgId: string,
  userId: string,
  approvalId: string,
  approved: boolean,
): Promise<{ ok: boolean; message: string }> {
  const approval = await dbOne<any>(
    'SELECT * FROM delivery_approvals WHERE id = $1 AND org_id = $2',
    [approvalId, orgId],
  );
  if (!approval) throw ApiError.notFound('Approval not found');
  if (approval.status !== 'pending') throw ApiError.conflict('This approval has already been handled');
  if (new Date(approval.expires_at).getTime() < Date.now()) {
    await dbQuery(`UPDATE delivery_approvals SET status = 'expired' WHERE id = $1`, [approvalId]);
    throw ApiError.conflict('This approval has expired');
  }
  const outcome = await resumeAfterApproval(orgId, approval.execution_id, approved, userId);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE delivery_approvals SET status = $2, decided_at = now(), decided_via = 'dashboard' WHERE id = $1`,
      [approvalId, approved ? 'approved' : 'rejected'],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: approved ? 'delivery.approval_approved' : 'delivery.approval_rejected',
      resourceType: 'delivery_approval',
      resourceId: approvalId,
      metadata: { action: approval.action, deploymentId: approval.deployment_id },
    });
  });
  return outcome;
}

export async function listClientsForPicker(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, name, type, status FROM clients WHERE org_id = $1 AND status <> 'archived' ORDER BY name`,
      [orgId],
    );
    return rows;
  });
}

/** Creates a link channel for a deployment and returns its one-time password. */
export async function ensurePrivateLink(orgId: string, userId: string, deploymentId: string) {
  const existing = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT * FROM agent_access_channels WHERE deployment_id = $1 AND org_id = $2 AND channel = 'link'`,
      [deploymentId, orgId],
    );
    return rows[0] ?? null;
  });
  if (existing) return { ...mapChannel(existing), created: false };
  const password = randomToken(9).replace(/[-_]/g, '').slice(0, 12);
  const channel = await createAccessChannel(orgId, userId, deploymentId, { channel: 'link', accessMode: 'invite', password });
  return { ...channel, created: true, password };
}

export async function resolveDeploymentConversation(channel: ResolvedChannel, externalId: string) {
  const share = channel.settings?.shareConversationsAcrossChannels === true;
  const verified = await resolveSender(channel, externalId);
  const externalRef = share && verified ? `identity:${verified.identityId}` : `${channel.channel}:${channel.id}:${externalId}`;
  return createConversation(channel.orgId, {
    agentId: channel.agentId,
    channel: channel.channel === 'whatsapp' ? 'whatsapp' : channel.channel,
    title: `${channel.channel} · ${externalId}`,
    externalRef,
  });
}
