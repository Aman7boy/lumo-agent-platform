import { dbOne, withPlatform, withTenant, type Q } from '../db/index.js';
import { decryptJson, encryptJson, maskSecret } from '../lib/crypto.js';
import { ApiError } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import {
  CONFIG_CATEGORIES,
  getConfigAdapter,
  getConfigCategory,
  isConfigSecretField,
  fieldAppliesToAdapter,
  isFieldRequired,
  type ConfigCategory,
  type ConfigField,
} from '../../shared/configuration-catalog.js';
import { runConnectionTest, type RuntimeProvider } from './configuration-adapters.js';

export interface ConfigurationScope {
  orgId: string | null;
  userId: string | null;
  isPlatform: boolean;
}

interface ProviderRow {
  id: string;
  org_id: string | null;
  category: string;
  name: string;
  adapter: string;
  description: string | null;
  base_url: string | null;
  config: Record<string, any>;
  secrets_enc: string | null;
  secret_hints: Record<string, string>;
  header_names: string[];
  header_hints: Record<string, string>;
  capabilities: string[];
  docs_url: string | null;
  is_enabled: boolean;
  is_active: boolean;
  last_test_status: string | null;
  last_test_error: string | null;
  last_test_details: Record<string, any> | null;
  last_test_latency_ms: number | null;
  last_tested_at: string | null;
  created_by: string | null;
  updated_by: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export const CONFIGURATION_ADAPTER_HINT =
  'The connection is only considered operational after a real backend test succeeds. API keys, tokens and passwords are encrypted at rest and never returned to the browser.';

/* --------------------------------- helpers --------------------------------- */

function isScopePlatform(scope: ConfigurationScope): boolean {
  return scope.isPlatform === true;
}

function scopeWhere(scope: ConfigurationScope, alias = 'p'): { sql: string; params: unknown[] } {
  if (isScopePlatform(scope)) return { sql: `${alias}.org_id IS NULL`, params: [] };
  return { sql: `(${alias}.org_id = $1 OR ${alias}.org_id IS NULL)`, params: [scope.orgId] };
}

function encryptHeaders(headers: Record<string, string>): string | null {
  return Object.keys(headers).length ? encryptJson(headers) : null;
}

function decryptRowSecrets(row: Pick<ProviderRow, 'secrets_enc' | 'header_names'>): { secrets: Record<string, string>; headers: Record<string, string> } {
  const all = row.secrets_enc ? decryptJson<Record<string, string>>(row.secrets_enc) : {};
  const headers: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(all ?? {})) {
    if (key === '__headers') continue;
    if (typeof value === 'string') secrets[key] = value;
  }
  const headerBag = all?.__headers;
  if (headerBag && typeof headerBag === 'object') {
    for (const [key, value] of Object.entries(headerBag)) {
      if (typeof value === 'string') headers[key] = value;
    }
  }
  return { secrets, headers };
}

function fullSecrets(row: ProviderRow): Record<string, string> {
  const { secrets, headers } = decryptRowSecrets(row);
  const all: Record<string, string> = { ...secrets };
  if (Object.keys(headers).length) all.__headers = headers as any;
  return all;
}

function categoryOf(row: ProviderRow): ConfigCategory {
  const category = getConfigCategory(row.category);
  if (!category) throw ApiError.badRequest(`Unknown configuration category: ${row.category}`);
  return category;
}

function configIsEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

function completenessOf(row: Pick<ProviderRow, 'category' | 'adapter' | 'base_url' | 'config' | 'secret_hints' | 'header_names'>): {
  completeness: number;
  missingFields: { key: string; label: string }[];
  requiredFields: number;
  requiredPresent: number;
} {
  const category = getConfigCategory(row.category);
  if (!category) return { completeness: 0, missingFields: [], requiredFields: 0, requiredPresent: 0 };
  const fields = category.fields.filter((field) => fieldAppliesToAdapter(field, row.adapter));
  const required = fields.filter((field) => isFieldRequired(field, row.adapter));
  const missing: { key: string; label: string }[] = [];
  let present = 0;
  for (const field of required) {
    const isPresent = isConfigSecretField(field)
      ? Boolean(row.secret_hints?.[field.key])
      : field.key === 'baseUrl'
        ? Boolean(row.base_url || row.config?.baseUrl)
        : !configIsEmpty(row.config?.[field.key]);
    if (isPresent) present += 1;
    else missing.push({ key: field.key, label: field.label });
  }
  return {
    completeness: required.length ? Math.round((present / required.length) * 100) : 100,
    missingFields: missing,
    requiredFields: required.length,
    requiredPresent: present,
  };
}

/* ---------------------------------- read ----------------------------------- */

function publicRow(row: ProviderRow, defaultProviderId: string | null): Record<string, any> {
  const completeness = completenessOf(row);
  return {
    id: row.id,
    scope: row.org_id ? 'organization' : 'platform',
    orgId: row.org_id,
    category: row.category,
    name: row.name,
    adapter: row.adapter,
    description: row.description,
    baseUrl: row.base_url,
    config: row.config ?? {},
    secretHints: row.secret_hints ?? {},
    headerNames: row.header_names ?? [],
    headerHints: row.header_hints ?? {},
    capabilities: row.capabilities ?? [],
    docsUrl: row.docs_url,
    isEnabled: row.is_enabled,
    isActive: row.is_active,
    isDefault: defaultProviderId === row.id,
    status: row.is_active && row.is_enabled && row.last_test_status === 'ok' ? 'operational' : row.last_test_status === 'error' ? 'error' : 'needs_test',
    lastTestStatus: row.last_test_status,
    lastTestError: row.last_test_error,
    lastTestDetails: row.last_test_details,
    lastTestLatencyMs: row.last_test_latency_ms,
    lastTestedAt: row.last_tested_at,
    completeness: completeness.completeness,
    missingFields: completeness.missingFields,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function effectiveDefaults(q: Q, scope: ConfigurationScope): Promise<Map<string, string>> {
  const rows = isScopePlatform(scope)
    ? (await q.query<{ category: string; provider_id: string }>('SELECT category, provider_id FROM service_provider_defaults WHERE org_id IS NULL')).rows
    : (
        await q.query<{ category: string; provider_id: string; org_id: string | null }>(
          'SELECT category, provider_id, org_id FROM service_provider_defaults WHERE org_id = $1 OR org_id IS NULL ORDER BY (org_id IS NOT NULL) ASC',
          [scope.orgId],
        )
      ).rows;
  const map = new Map<string, string>();
  for (const row of rows as any[]) map.set(row.category, row.provider_id);
  return map;
}

export async function listConfigurationProviders(scope: ConfigurationScope, filters: { category?: string } = {}) {
  const run = async (q: Q) => {
    const where = scopeWhere(scope);
    const params = [...where.params];
    let sql = `SELECT p.* FROM service_providers p WHERE ${where.sql}`;
    if (filters.category) {
      params.push(filters.category);
      sql += ` AND p.category = $${params.length}`;
    }
    sql += ` ORDER BY p.org_id NULLS LAST, p.category, p.created_at ASC`;
    const rows = (await q.query<ProviderRow>(sql, params)).rows;
    const defaults = await effectiveDefaults(q, scope);
    return rows.map((row) => publicRow(row, defaults.get(row.category) ?? null));
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId! }, run);
}

export async function getConfigurationProvider(scope: ConfigurationScope, providerId: string) {
  const run = async (q: Q) => {
    const where = scopeWhere(scope);
    const params = [providerId, ...where.params];
    const row = (await q.query<ProviderRow>(`SELECT p.* FROM service_providers p WHERE p.id = $1 AND ${where.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)}`, params)).rows[0];
    if (!row) throw ApiError.notFound('Configuration provider not found');
    const defaults = await effectiveDefaults(q, scope);
    const defaultId = defaults.get(row.category);
    return { row, view: publicRow(row, defaultId ?? null), defaultId: defaultId ?? null };
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId! }, run);
}

/* --------------------------------- parsing --------------------------------- */

interface ParsedInput {
  category: ConfigCategory;
  name: string;
  adapter: string;
  description: string | null;
  baseUrl: string | null;
  docsUrl: string | null;
  config: Record<string, any>;
  secrets: Record<string, string>;
  clearSecretKeys: string[];
  headers: Record<string, string>;
  clearHeaderKeys: string[];
  capabilities: string[];
}

function validateUrlValue(value: string, label: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
    return value;
  } catch {
    throw ApiError.badRequest(`${label} must be a valid http(s) URL`);
  }
}

function parseProviderInput(body: any, partial = false): Partial<ParsedInput> & { providedKeys?: string[] } {
  if (!body || typeof body !== 'object') throw ApiError.badRequest('Invalid configuration payload');
  const previousCategory = body.__category as string | undefined;
  const previousAdapter = body.__adapter as string | undefined;
  const categoryId = body.category ?? previousCategory;
  if (!partial && !categoryId) throw ApiError.badRequest('Provider category is required');
  const category = categoryId ? getConfigCategory(String(categoryId)) : undefined;
  if (categoryId && !category) throw ApiError.badRequest(`Unknown provider category: ${String(categoryId)}`);
  const adapterValue = body.adapter ?? body.kind ?? previousAdapter;
  if (!partial && !adapterValue) throw ApiError.badRequest('Provider type / adapter is required');
  const adapter = adapterValue ? String(adapterValue) : '';
  if (adapter && category && !getConfigAdapter(category.id, adapter)) {
    throw ApiError.badRequest(`Unsupported adapter "${adapter}" for category "${category.id}"`);
  }
  const result: Partial<ParsedInput> & { providedKeys?: string[] } = { providedKeys: Object.keys(body) };
  if (category) result.category = category;
  if (body.name !== undefined) {
    const name = String(body.name ?? '').trim();
    if (name.length < 2) throw ApiError.badRequest('Provider name must be at least 2 characters');
    if (name.length > 120) throw ApiError.badRequest('Provider name must be 120 characters or fewer');
    result.name = name;
  } else if (!partial) {
    throw ApiError.badRequest('Provider name is required');
  }
  if (adapter) result.adapter = adapter;
  if (body.description !== undefined) result.description = body.description ? String(body.description).trim().slice(0, 1000) : null;
  if (body.docsUrl !== undefined) {
    const docs = body.docsUrl ? String(body.docsUrl).trim() : null;
    result.docsUrl = docs ? validateUrlValue(docs, 'Documentation URL') : null;
  }
  if (body.capabilities !== undefined) {
    if (!Array.isArray(body.capabilities)) throw ApiError.badRequest('Capabilities must be a list of strings');
    result.capabilities = body.capabilities.map((value: unknown) => String(value).trim()).filter(Boolean).slice(0, 50);
  }
  if (body.baseUrl !== undefined) {
    const base = body.baseUrl ? String(body.baseUrl).trim().replace(/\/+$/, '') : null;
    if (base) validateUrlValue(base, 'Base URL');
    result.baseUrl = base;
  }
  const configInput: Record<string, any> = { ...(body.config && typeof body.config === 'object' ? body.config : {}) };
  const secretsInput: Record<string, any> = { ...(body.secrets && typeof body.secrets === 'object' ? body.secrets : {}) };
  const clearSecrets = new Set<string>(Array.isArray(body.clearSecretKeys) ? body.clearSecretKeys.map(String) : []);
  const clearHeaders = new Set<string>(Array.isArray(body.clearHeaderKeys) ? body.clearHeaderKeys.map(String) : []);
  const headers: Record<string, string> = {};
  const headerInput = body.headers && typeof body.headers === 'object' ? body.headers : {};
  for (const [key, raw] of Object.entries(headerInput)) {
    const name = key.trim();
    if (!name) continue;
    if (raw === null || raw === '') clearHeaders.add(name);
    else headers[name] = String(raw);
  }
  if (category) {
    for (const field of category.fields) {
      if (isConfigSecretField(field)) {
        const direct = body[field.key] !== undefined ? body[field.key] : secretsInput[field.key];
        if (direct !== undefined && direct !== null) {
          if (direct === '') clearSecrets.add(field.key);
          else secretsInput[field.key] = String(direct);
        }
      } else {
        const direct = body[field.key] !== undefined ? body[field.key] : configInput[field.key];
        if (direct !== undefined) {
          if (field.key === 'baseUrl') {
            const value = direct ? String(direct).trim().replace(/\/+$/, '') : null;
            if (value) validateUrlValue(value, 'Base URL');
            result.baseUrl = value;
            delete configInput.baseUrl;
          } else {
            configInput[field.key] = direct;
          }
        }
      }
    }
  }
  // Every non-field key in `secrets` is accepted (custom credentials for custom providers).
  const secrets: Record<string, string> = {};
  for (const [key, raw] of Object.entries(secretsInput)) {
    const cleanKey = String(key).trim();
    if (!cleanKey || cleanKey === '__headers') continue;
    if (raw === null || raw === '') clearSecrets.add(cleanKey);
    else if (raw !== undefined) secrets[cleanKey] = String(raw);
  }
  const mergedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) mergedHeaders[key] = value;
  result.config = configInput;
  result.secrets = secrets;
  result.clearSecretKeys = [...clearSecrets];
  result.clearHeaderKeys = [...clearHeaders];
  result.headers = mergedHeaders;
  return result;
}

function cleanConfigValue(value: any): any {
  if (typeof value === 'string') return value.trim();
  return value;
}

/* ---------------------------------- create --------------------------------- */

export async function createConfigurationProvider(scope: ConfigurationScope, body: any) {
  const input = parseProviderInput(body) as ParsedInput;
  const run = async (q: Q) => {
    const config: Record<string, any> = {};
    for (const [key, value] of Object.entries(input.config ?? {})) {
      if (!configIsEmpty(value)) config[key] = cleanConfigValue(value);
    }
    const hints: Record<string, string> = {};
    const storedSecrets: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.secrets ?? {})) {
      if (!value) continue;
      storedSecrets[key] = value;
      hints[key] = maskSecret(value);
    }
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    const headerHints: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) headerHints[key] = maskSecret(value);
    if (Object.keys(headers).length) storedSecrets.__headers = headers as any;
    const secretsEnc = Object.keys(storedSecrets).length
      ? encryptJson(Object.fromEntries(Object.entries(storedSecrets).map(([key, value]) => [key, value])))
      : null;
    const orgId = isScopePlatform(scope) ? null : scope.orgId;
    try {
      const { rows } = await q.query<{ id: string }>(
        `INSERT INTO service_providers
          (org_id, category, name, adapter, description, base_url, config, secrets_enc, secret_hints,
           header_names, header_hints, capabilities, docs_url, is_enabled, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,false,$15,$15) RETURNING id`,
        [
          orgId,
          input.category.id,
          input.name,
          input.adapter,
          input.description ?? null,
          input.baseUrl ?? null,
          JSON.stringify(config),
          secretsEnc,
          JSON.stringify(hints),
          Object.keys(headers),
          JSON.stringify(headerHints),
          input.capabilities ?? [],
          input.docsUrl ?? null,
          body.isEnabled === false ? false : true,
          scope.userId,
        ],
      );
      const id = rows[0]!.id;
      await recordAudit(q, {
        orgId,
        actorUserId: scope.userId,
        action: 'configuration.provider_created',
        resourceType: 'service_provider',
        resourceId: id,
        metadata: { category: input.category.id, name: input.name, adapter: input.adapter },
      });
      return { id };
    } catch (error: any) {
      if (error?.code === '23505') {
        throw ApiError.conflict('A provider with this name already exists in this category. Choose a different name.');
      }
      throw error;
    }
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

/* ---------------------------------- update --------------------------------- */

export async function updateConfigurationProvider(scope: ConfigurationScope, providerId: string, body: any) {
  const run = async (q: Q) => {
    const where = scopeWhere(scope);
    const params = [providerId, ...where.params];
    const existing = (
      await q.query<ProviderRow>(
        `SELECT p.* FROM service_providers p WHERE p.id = $1 AND ${where.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)} FOR UPDATE`,
        params,
      )
    ).rows[0];
    if (!existing) throw ApiError.notFound('Configuration provider not found');
    if (!isScopePlatform(scope) && !existing.org_id) {
      throw ApiError.forbidden('Platform providers are managed by the platform owner and are read-only in a workspace.');
    }
    const mergedBody = { ...body, __category: existing.category, __adapter: body.adapter ?? body.kind ?? existing.adapter };
    const input = parseProviderInput(mergedBody, true);
    const nextCategory = input.category ?? categoryOf(existing);
    const nextAdapter = input.adapter ?? existing.adapter;
    if (!getConfigAdapter(nextCategory.id, nextAdapter)) throw ApiError.badRequest(`Unsupported adapter "${nextAdapter}" for category "${nextCategory.id}"`);

    // Config merge: blank values remove a key; omitted keys stay untouched.
    const config: Record<string, any> = { ...(existing.config ?? {}) };
    for (const [key, value] of Object.entries(input.config ?? {})) {
      if (configIsEmpty(value)) delete config[key];
      else config[key] = cleanConfigValue(value);
    }
    const { secrets: oldSecrets } = decryptRowSecrets(existing);
    const secrets: Record<string, string> = { ...oldSecrets };
    const hints: Record<string, string> = { ...(existing.secret_hints ?? {}) };
    for (const key of input.clearSecretKeys ?? []) {
      delete secrets[key];
      delete hints[key];
    }
    for (const [key, value] of Object.entries(input.secrets ?? {})) {
      if (!value) continue;
      secrets[key] = value;
      hints[key] = maskSecret(value);
    }
    // Headers merge: existing header values stay unless explicitly cleared or replaced.
    const { headers: oldHeaders } = decryptRowSecrets(existing);
    const headers: Record<string, string> = { ...oldHeaders };
    for (const key of input.clearHeaderKeys ?? []) delete headers[key];
    for (const [key, value] of Object.entries(input.headers ?? {})) headers[key] = value;
    const headerNames = Object.keys(headers);
    const headerHints: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) headerHints[key] = maskSecret(value);

    const nextBaseUrl = input.baseUrl !== undefined ? input.baseUrl : existing.base_url;
    const nextName = input.name ?? existing.name;
    const nextDescription = input.description !== undefined ? input.description : existing.description;
    const nextDocsUrl = input.docsUrl !== undefined ? input.docsUrl : existing.docs_url;
    const nextCapabilities = input.capabilities !== undefined ? input.capabilities : existing.capabilities;
    const nextConfig: Record<string, any> = { ...config };
    // baseUrl is stored in its own column, never duplicated in config.
    delete nextConfig.baseUrl;
    const nextSecrets: Record<string, string> = { ...secrets };
    if (headerNames.length) nextSecrets.__headers = headers as any;
    else delete nextSecrets.__headers;

    const sensitiveChanged =
      existing.adapter !== nextAdapter ||
      existing.category !== nextCategory.id ||
      (existing.base_url ?? '') !== (nextBaseUrl ?? '') ||
      JSON.stringify(existing.config ?? {}) !== JSON.stringify(nextConfig) ||
      JSON.stringify(oldSecrets) !== JSON.stringify(secrets) ||
      JSON.stringify(oldHeaders) !== JSON.stringify(headers);

    let isEnabled = body.isEnabled !== undefined ? Boolean(body.isEnabled) : existing.is_enabled;
    let isActive = body.isActive !== undefined ? Boolean(body.isActive) : existing.is_active;
    let lastTestStatus: string | null = existing.last_test_status;
    let lastTestError: string | null = existing.last_test_error;
    let lastTestDetails: any = existing.last_test_details;
    let lastTestLatencyMs: number | null = existing.last_test_latency_ms;
    let lastTestedAt: string | null = existing.last_tested_at;
    if (sensitiveChanged) {
      lastTestStatus = null;
      lastTestError = null;
      lastTestDetails = null;
      lastTestLatencyMs = null;
      lastTestedAt = null;
      // Changing the configuration invalidates a previous verification. It must be tested again.
      isActive = false;
    }
    if (isActive) {
      if (sensitiveChanged || lastTestStatus !== 'ok') {
        throw ApiError.badRequest('Run a successful connection test before activating this provider.');
      }
      if (!isEnabled) throw ApiError.badRequest('A disabled provider cannot be active.');
    }
    const secretsEnc = Object.keys(nextSecrets).length ? encryptJson(nextSecrets) : null;
    try {
      await q.query(
        `UPDATE service_providers SET
           category = $2, name = $3, adapter = $4, description = $5, base_url = $6, config = $7,
           secrets_enc = $8, secret_hints = $9, header_names = $10, header_hints = $11,
           capabilities = $12, docs_url = $13, is_enabled = $14, is_active = $15,
           last_test_status = $16, last_test_error = $17, last_test_details = $18, last_test_latency_ms = $19,
           last_tested_at = $20, updated_by = $21, version = version + 1, updated_at = now()
         WHERE id = $1`,
        [
          providerId,
          nextCategory.id,
          nextName,
          nextAdapter,
          nextDescription,
          nextBaseUrl,
          JSON.stringify(nextConfig),
          secretsEnc,
          JSON.stringify(hints),
          headerNames,
          JSON.stringify(headerHints),
          nextCapabilities,
          nextDocsUrl,
          isEnabled,
          isActive,
          lastTestStatus,
          lastTestError,
          lastTestDetails ? JSON.stringify(lastTestDetails) : null,
          lastTestLatencyMs,
          lastTestedAt,
          scope.userId,
        ],
      );
    } catch (error: any) {
      if (error?.code === '23505') throw ApiError.conflict('A provider with this name already exists in this category.');
      throw error;
    }
    await recordAudit(q, {
      orgId: isScopePlatform(scope) ? null : scope.orgId,
      actorUserId: scope.userId,
      action: sensitiveChanged ? 'configuration.provider_updated_requires_retest' : 'configuration.provider_updated',
      resourceType: 'service_provider',
      resourceId: providerId,
      metadata: {
        category: nextCategory.id,
        name: nextName,
        adapter: nextAdapter,
        changedFields: Object.keys(body ?? {}).filter((key) => !['name', 'description'].includes(key)),
        sensitiveChanged,
        isActive,
      },
    });
    return { ok: true, requiresRetest: sensitiveChanged, isActive };
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

/* ---------------------------------- delete --------------------------------- */

export async function deleteConfigurationProvider(scope: ConfigurationScope, providerId: string) {
  const run = async (q: Q) => {
    const where = scopeWhere(scope);
    const params = [providerId, ...where.params];
    const row = (
      await q.query<ProviderRow>(
        `SELECT p.* FROM service_providers p WHERE p.id = $1 AND ${where.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)}`,
        params,
      )
    ).rows[0];
    if (!row) throw ApiError.notFound('Configuration provider not found');
    if (!isScopePlatform(scope) && !row.org_id) {
      throw ApiError.forbidden('Platform providers are managed by the platform owner and are read-only in a workspace.');
    }
    await q.query('DELETE FROM service_providers WHERE id = $1', [providerId]);
    await recordAudit(q, {
      orgId: isScopePlatform(scope) ? null : scope.orgId,
      actorUserId: scope.userId,
      action: 'configuration.provider_deleted',
      resourceType: 'service_provider',
      resourceId: providerId,
      metadata: { category: row.category, name: row.name, adapter: row.adapter },
    });
    return { ok: true };
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

/* ---------------------------------- default -------------------------------- */

export async function setConfigurationDefault(scope: ConfigurationScope, providerId: string) {
  const run = async (q: Q) => {
    const where = scopeWhere(scope);
    const params = [providerId, ...where.params];
    const row = (
      await q.query<ProviderRow>(
        `SELECT p.* FROM service_providers p WHERE p.id = $1 AND ${where.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)}`,
        params,
      )
    ).rows[0];
    if (!row) throw ApiError.notFound('Configuration provider not found');
    if (!isScopePlatform(scope) && !row.org_id) {
      throw ApiError.forbidden('Platform providers and global defaults are managed by the platform owner.');
    }
    if (!row.is_enabled) throw ApiError.badRequest('Enable this provider before making it the default.');
    if (!row.is_active || row.last_test_status !== 'ok') {
      throw ApiError.badRequest('Only an active provider with a successful connection test can be the default.');
    }
    const orgId = isScopePlatform(scope) ? null : scope.orgId;
    if (orgId) {
      await q.query('DELETE FROM service_provider_defaults WHERE org_id = $1 AND category = $2', [orgId, row.category]);
    } else {
      await q.query('DELETE FROM service_provider_defaults WHERE org_id IS NULL AND category = $1', [row.category]);
    }
    await q.query(
      'INSERT INTO service_provider_defaults (org_id, category, provider_id, updated_by) VALUES ($1,$2,$3,$4)',
      [orgId, row.category, providerId, scope.userId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: scope.userId,
      action: 'configuration.default_selected',
      resourceType: 'service_provider',
      resourceId: providerId,
      metadata: { category: row.category, name: row.name },
    });
    return { ok: true, category: row.category, providerId };
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

/* ------------------------------- connection test ---------------------------- */

export function runtimeFromRow(row: ProviderRow): RuntimeProvider {
  const { secrets, headers } = decryptRowSecrets(row);
  return {
    id: row.id,
    orgId: row.org_id,
    category: row.category,
    name: row.name,
    adapter: row.adapter,
    baseUrl: row.base_url,
    config: row.config ?? {},
    secrets,
    headers,
    timeoutMs: Number(row.config?.timeoutMs ?? 30000),
  };
}

export async function testConfigurationProvider(scope: ConfigurationScope, providerId: string) {
  const run = async (q: Q) => {
    const where = scopeWhere(scope);
    const params = [providerId, ...where.params];
    const row = (
      await q.query<ProviderRow>(
        `SELECT p.* FROM service_providers p WHERE p.id = $1 AND ${where.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`)}`,
        params,
      )
    ).rows[0];
    if (!row) throw ApiError.notFound('Configuration provider not found');
    if (!isScopePlatform(scope) && !row.org_id) {
      throw ApiError.forbidden('Platform providers can only be tested by a platform owner.');
    }
    const completeness = completenessOf(row);
    if (completeness.missingFields.length) {
      const message = `Complete the configuration before testing. Missing: ${completeness.missingFields.map((field) => field.label).join(', ')}.`;
      await q.query(
        `UPDATE service_providers SET last_test_status = 'error', last_test_error = $2, last_test_details = $3, last_test_latency_ms = NULL,
                last_tested_at = now(), is_active = false, version = version + 1, updated_at = now() WHERE id = $1`,
        [providerId, message.slice(0, 500), JSON.stringify({ stage: 'validation', completeness: completeness.completeness })],
      );
      return { ok: false, message, details: { stage: 'validation', missingFields: completeness.missingFields } };
    }
    const started = Date.now();
    try {
      const runtime = runtimeFromRow(row);
      const result = await runConnectionTest(runtime);
      const latency = Date.now() - started;
      await q.query(
        `UPDATE service_providers SET last_test_status = 'ok', last_test_error = NULL, last_test_details = $2, last_test_latency_ms = $3,
                last_tested_at = now(), version = version + 1, updated_at = now() WHERE id = $1`,
        [providerId, JSON.stringify(result.details ?? {}), latency],
      );
      await recordAudit(q, {
        orgId: isScopePlatform(scope) ? null : scope.orgId,
        actorUserId: scope.userId,
        action: 'configuration.provider_tested',
        resourceType: 'service_provider',
        resourceId: providerId,
        metadata: { category: row.category, name: row.name, adapter: row.adapter, ok: true, latencyMs: latency },
      });
      return { ok: true, message: result.message, details: result.details ?? {}, latencyMs: latency };
    } catch (error) {
      const message = (error as Error).message || 'Connection test failed';
      const latency = Date.now() - started;
      await q.query(
        `UPDATE service_providers SET last_test_status = 'error', last_test_error = $2, last_test_details = $3, last_test_latency_ms = $4,
                last_tested_at = now(), is_active = false, version = version + 1, updated_at = now() WHERE id = $1`,
        [providerId, message.slice(0, 500), JSON.stringify({ stage: 'connection' }), latency],
      );
      await recordAudit(q, {
        orgId: isScopePlatform(scope) ? null : scope.orgId,
        actorUserId: scope.userId,
        action: 'configuration.provider_tested',
        resourceType: 'service_provider',
        resourceId: providerId,
        metadata: { category: row.category, name: row.name, adapter: row.adapter, ok: false, error: message.slice(0, 200), latencyMs: latency },
      });
      return { ok: false, message, latencyMs: latency };
    }
  };
  return isScopePlatform(scope) ? withPlatform(run) : withTenant({ orgId: scope.orgId!, userId: scope.userId }, run);
}

/* ----------------------------- runtime resolution -------------------------- */

/**
 * Resolves an operational provider: enabled, active, and with a successful real test.
 * Order: organization default, platform default, newest operational organization
 * provider, newest operational platform provider. Never returns an untested row.
 */
export async function resolveRuntimeProvider(orgId: string | null, category: string): Promise<RuntimeProvider | null> {
  if (!getConfigCategory(category)) return null;
  const run = async (q: Q): Promise<ProviderRow | null> => {
    const params = [category];
    let defaultSql = `SELECT p.* FROM service_providers p
      JOIN service_provider_defaults d ON d.provider_id = p.id AND d.category = p.category
      WHERE p.category = $1 AND p.is_enabled = true AND p.is_active = true AND p.last_test_status = 'ok'`;
    if (orgId) {
      params.push(orgId);
      defaultSql += ` AND (d.org_id = $${params.length} OR d.org_id IS NULL)`;
      defaultSql += ` ORDER BY (d.org_id IS NOT NULL) DESC LIMIT 1`;
    } else {
      defaultSql += ' AND d.org_id IS NULL LIMIT 1';
    }
    const defaultRow = (await q.query<ProviderRow>(defaultSql, params)).rows[0];
    if (defaultRow) return defaultRow;
    const fallbackParams: unknown[] = [category];
    let fallbackSql = `SELECT p.* FROM service_providers p
      WHERE p.category = $1 AND p.is_enabled = true AND p.is_active = true AND p.last_test_status = 'ok'`;
    if (orgId) {
      fallbackParams.push(orgId);
      fallbackSql += ` AND (p.org_id = $2 OR p.org_id IS NULL) ORDER BY (p.org_id IS NOT NULL) DESC, p.updated_at DESC LIMIT 1`;
    } else {
      fallbackSql += ' AND p.org_id IS NULL ORDER BY p.updated_at DESC LIMIT 1';
    }
    return (await q.query<ProviderRow>(fallbackSql, fallbackParams)).rows[0] ?? null;
  };
  const row = orgId ? await withTenant({ orgId }, run) : await withPlatform(run);
  return row ? runtimeFromRow(row) : null;
}

/** Runtime helper for optional per-organization services. Never throws for a missing config. */
export async function tryResolveRuntimeProvider(orgId: string | null, category: string): Promise<RuntimeProvider | null> {
  try {
    return await resolveRuntimeProvider(orgId, category);
  } catch {
    return null;
  }
}

/** Status used by documents and runtime health checks. */
export async function configurationStatusForOrg(orgId: string) {
  const rows = await listConfigurationProviders({ orgId, userId: null, isPlatform: false });
  return rows.map((row: any) => ({
    id: row.id,
    scope: row.scope,
    category: row.category,
    name: row.name,
    adapter: row.adapter,
    status: row.status,
    isActive: row.isActive,
    isEnabled: row.isEnabled,
    isDefault: row.isDefault,
    completeness: row.completeness,
    lastTestedAt: row.lastTestedAt,
  }));
}

/** Catalog for the UI: no secrets, only field metadata and adapter lists. */
export function configurationCatalog() {
  return { categories: CONFIG_CATEGORIES, hint: CONFIGURATION_ADAPTER_HINT };
}

/**
 * Existence check used by summaries without exposing secret material.
 * (Kept here so callers do not query the encrypted table directly.)
 */
export async function hasOperationalProvider(orgId: string, category: string): Promise<boolean> {
  return Boolean(await tryResolveRuntimeProvider(orgId, category));
}

export type { ConfigField };
