import fs from 'node:fs/promises';
// Playwright evaluates the functions in the extraction helpers inside the
// page, where `document` exists — the server tsconfig has no DOM lib, so the
// page-side helpers use minimal local types instead.
declare const document: any;
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';
import { config } from '../config.js';
import { dbQuery, withTenant } from '../db/index.js';
import { ApiError } from '../lib/errors.js';
import { assertPublicUrl, assertSafeUrl } from '../lib/ssrf.js';
import { encryptJson, decryptJson } from '../lib/crypto.js';
import { recordAudit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { tryResolveRuntimeProvider } from './configuration.js';

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type BrowserEngineName = 'chromium' | 'firefox' | 'webkit';

export interface BrowserStep {
  action: string;
  selector?: string;
  locatorStrategy?: string;
  role?: string;
  accessibleName?: string;
  text?: string;
  value?: string;
  url?: string;
  key?: string;
  label?: string;
  checked?: boolean;
  outputVariable?: string;
  waitUntil?: string;
  timeoutMs?: number;
  fullPage?: boolean;
  x?: number;
  y?: number;
  /** e.g. 'visible' | 'hidden' | 'attached' | 'detached' for wait_for_selector */
  state?: string;
  /** For assert_title / assert_text expectations. */
  expected?: string;
  /** For evaluate: a JS expression string (restricted, see security notes). */
  expression?: string;
  filePath?: string;
  downloadName?: string;
  /** Explicit approval gate for this action (in addition to automatic
   *  detection of sensitive actions such as form submit). */
  requiresApproval?: boolean;
  approvalReason?: string;
  /** Registered website (domain allowlist + default timeout). */
  websiteId?: string;
}

export interface CollectedArtifact {
  stepIndex: number;
  kind: 'screenshot' | 'download';
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface CollectedExtraction {
  outputVariable?: string;
  kind: string;
  data: unknown;
}

export interface BrowserRunOptions {
  orgId: string;
  workflowId?: string | null;
  executionId?: string | null;
  userId?: string | null;
  /** Saved browser session row (encrypted storage state) to restore. */
  sessionRowId?: string | null;
  /** Persist resulting storage state back to this session row. */
  saveSessionRowId?: string | null;
  isCancelled?: () => Promise<boolean>;
  onProgress?: (info: { stepIndex: number; totalSteps: number; action: string; message: string }) => Promise<void>;
  maxDurationMs?: number;
  maxPages?: number;
  viewport?: { width: number; height: number };
  initialUrl?: string;
  /** Registered website whose allowlist/timeout/account apply to this run. */
  websiteId?: string | null;
  /** Domain allowlist loaded from a registered website. */
  allowedDomains?: string[];
  defaultTimeoutMs?: number;
  /** Worker mode: return artifacts/extractions inline instead of writing to
   *  this host's database and disk. */
  inlineArtifacts?: boolean;
  /** Worker mode: storage state sent from the backend (never persisted here). */
  restoreStorageState?: unknown;
  /** Worker mode: include the resulting storage state in the result. */
  collectSessionState?: boolean;
  /** Worker-local execution: skip database lookups (limits, website, account). */
  skipOrgLimits?: boolean;
  /** Internal: collected inline artifacts for the current step. */
  collectedArtifacts?: CollectedArtifact[];
  collectedExtractions?: CollectedExtraction[];
  currentStepIndex?: number;
}

export interface BrowserStepResult {
  index: number;
  action: string;
  selector?: string;
  status: 'ok' | 'error' | 'skipped';
  detail: string;
  url?: string;
  title?: string;
  outputVariable?: string;
  screenshotArtifactId?: string;
  downloadArtifactId?: string;
  durationMs: number;
}

export interface BrowserRunResult {
  status: 'success' | 'failed' | 'cancelled' | 'timed_out';
  engine: BrowserEngineName | null;
  steps: BrowserStepResult[];
  outputs: Record<string, unknown>;
  error?: string;
  startedAt: string;
  finishedAt: string;
  /** Present in worker mode so the backend can persist artifacts. */
  artifacts?: CollectedArtifact[];
  extractions?: CollectedExtraction[];
  storageState?: unknown;
}

/* -------------------------------------------------------------------------- */
/* Engine probing: a browser is only "available" after a real page loads.    */
/* -------------------------------------------------------------------------- */

interface EngineProbe {
  engine: BrowserEngineName;
  available: boolean;
  version?: string;
  error?: string;
}

export interface BrowserRuntimeSettings {
  configured: boolean;
  providerId: string | null;
  providerName: string | null;
  adapter: 'playwright_local' | 'playwright_cdp' | 'playwright_worker';
  enginePreference: BrowserEngineName[];
  executablePath: string | null;
  headless: boolean;
  remoteCdpUrl: string | null;
  workerUrl: string | null;
  workerToken: string | null;
  maxConcurrency: number;
  maxDurationMs: number;
  sessionTtlMinutes: number;
  screenshotRetentionDays: number;
}

const probeCache = new Map<string, { at: number; probe: EngineProbe }>();
const PROBE_TTL_MS = 60_000;

function engineModule(_name: BrowserEngineName): any {
  // Lazy require so the API boots and honestly reports browser_unavailable
  // when Playwright or its binaries are missing, instead of crashing.
  const requireFn = createRequire(import.meta.url);
  return requireFn('playwright');
}

function sanitizeEngine(value: unknown): BrowserEngineName | null {
  const name = String(value ?? '').trim().toLowerCase();
  return name === 'chromium' || name === 'firefox' || name === 'webkit' ? name : null;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), min), max);
}

function envEngines(): BrowserEngineName[] {
  const list = (config.browser.engines as string[]).map((name) => sanitizeEngine(name)).filter(Boolean) as BrowserEngineName[];
  return list.length ? list : ['chromium', 'firefox', 'webkit'];
}

/**
 * Effective browser runtime for a workspace. The default active, tested
 * browser_automation provider overrides engine, headless mode, executable path,
 * CDP URL and limits. Server environment values remain the defaults.
 */
/** Environment-based runtime without any database lookup (also used by the worker). */
export function baseBrowserRuntime(): BrowserRuntimeSettings {
  const base: BrowserRuntimeSettings = {
    configured: false,
    providerId: null,
    providerName: null,
    adapter: 'playwright_local',
    enginePreference: envEngines(),
    executablePath: config.browser.executablePath,
    headless: config.browser.headless,
    remoteCdpUrl: null,
    workerUrl: config.browser.workerUrl,
    workerToken: config.browser.workerToken,
    maxConcurrency: clampInt(config.browser.maxConcurrency, 1, 20, 2),
    maxDurationMs: clampInt(config.browser.maxDurationMs, 1000, 3_600_000, 5 * 60_000),
    sessionTtlMinutes: clampInt(config.browser.sessionTtlMinutes, 1, 1440, 30),
    screenshotRetentionDays: clampInt(config.browser.artifactRetentionDays, 1, 3650, 30),
  };
  // A server-wide worker URL applies to every workspace unless a workspace
  // provider overrides it.
  if (base.workerUrl) base.adapter = 'playwright_worker';
  return base;
}

export async function resolveBrowserRuntime(orgId?: string | null): Promise<BrowserRuntimeSettings> {
  const engines = envEngines();
  const base: BrowserRuntimeSettings = baseBrowserRuntime();
  if (!orgId) return base;
  const provider = await tryResolveRuntimeProvider(orgId, 'browser_automation');
  if (!provider) return base;
  const isCdp = provider.adapter === 'playwright_cdp';
  const isWorker = provider.adapter === 'playwright_worker';
  const engine = sanitizeEngine(provider.config.engine) ?? 'chromium';
  const enginePreference: BrowserEngineName[] = isCdp ? ['chromium'] : [engine, ...engines.filter((name) => name !== engine)];
  const headlessValue = provider.config.headless;
  const headless =
    typeof headlessValue === 'boolean'
      ? headlessValue
      : headlessValue === 'false'
        ? false
        : headlessValue === 'true'
          ? true
          : base.headless;
  const configuredPath = typeof provider.config.executablePath === 'string' ? provider.config.executablePath.trim() : '';
  const providerWorkerUrl = typeof provider.config.workerUrl === 'string' ? provider.config.workerUrl.trim() : '';
  const providerWorkerToken = typeof provider.secrets?.workerToken === 'string' ? provider.secrets.workerToken.trim() : '';
  const workerUrl = isWorker ? providerWorkerUrl || base.workerUrl : base.workerUrl && !isCdp ? base.workerUrl : null;
  const adapter = isWorker || (workerUrl && !isCdp) ? 'playwright_worker' : isCdp ? 'playwright_cdp' : 'playwright_local';
  return {
    configured: true,
    providerId: provider.id,
    providerName: provider.name,
    adapter,
    enginePreference,
    executablePath: configuredPath || base.executablePath,
    headless,
    remoteCdpUrl: isCdp ? String(provider.config.remoteCdpUrl || '').trim() || null : null,
    workerUrl: adapter === 'playwright_worker' ? workerUrl || base.workerUrl : null,
    workerToken: adapter === 'playwright_worker' ? providerWorkerToken || base.workerToken : null,
    maxConcurrency: clampInt(provider.config.maxConcurrency, 1, 20, base.maxConcurrency),
    maxDurationMs: clampInt(provider.config.maxDurationMs, 1000, 3_600_000, base.maxDurationMs),
    sessionTtlMinutes: clampInt(provider.config.sessionTtlMinutes, 1, 1440, base.sessionTtlMinutes),
    screenshotRetentionDays: clampInt(provider.config.screenshotRetentionDays, 1, 3650, base.screenshotRetentionDays),
  };
}

function launchOptions(runtime: BrowserRuntimeSettings): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    headless: runtime.headless,
    args: config.browser.launchArgs,
    timeout: 30_000,
  };
  if (runtime.executablePath) opts.executablePath = runtime.executablePath;
  return opts;
}

async function launchEngine(name: BrowserEngineName, runtime?: BrowserRuntimeSettings): Promise<{ browser: Browser; pw: any }> {
  const effective = runtime ?? (await resolveBrowserRuntime(null));
  const pw = engineModule(name);
  if (effective.adapter === 'playwright_cdp') {
    if (!effective.remoteCdpUrl) throw new Error('Remote CDP URL is required for the playwright_cdp adapter');
    const target = await assertSafeUrl(effective.remoteCdpUrl);
    const browser: Browser = await pw.chromium.connectOverCDP(target.toString(), { timeout: 20_000 });
    return { browser, pw };
  }
  const type = pw[name];
  if (!type) throw new Error(`Playwright has no "${name}" engine`);
  const browser: Browser = await type.launch(launchOptions(effective));
  return { browser, pw };
}

function probeCacheKey(name: BrowserEngineName, runtime: BrowserRuntimeSettings): string {
  return `${name}|${runtime.adapter}|${runtime.headless}|${runtime.executablePath ?? ''}|${runtime.remoteCdpUrl ?? ''}`;
}

export async function probeEngine(name: BrowserEngineName, force = false, runtime?: BrowserRuntimeSettings): Promise<EngineProbe> {
  const effective = runtime ?? (await resolveBrowserRuntime(null));
  const key = probeCacheKey(name, effective);
  const cached = probeCache.get(key);
  if (!force && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.probe;
  const launchName: BrowserEngineName = effective.adapter === 'playwright_cdp' ? 'chromium' : name;
  let probe: EngineProbe;
  try {
    const { browser } = await launchEngine(launchName, effective);
    try {
      const version = typeof browser.version === 'function' ? browser.version() : undefined;
      const page = await browser.newPage();
      await page.goto('data:text/html,<title>probe</title><p>ok</p>', { waitUntil: 'domcontentloaded', timeout: 15_000 });
      const title = await page.title();
      if (title !== 'probe') throw new Error(`probe page title mismatch: ${title}`);
      await page.close().catch(() => {});
      probe = { engine: launchName, available: true, version };
    } finally {
      await browser.close().catch(() => {});
    }
  } catch (error) {
    const message = (error as Error).message.split('\n')[0]?.slice(0, 300) ?? 'unknown error';
    probe = { engine: launchName, available: false, error: message };
  }
  probeCache.set(key, { at: Date.now(), probe });
  return probe;
}

/**
 * Authenticated request to the separate browser worker service. Used only when
 * the effective runtime adapter is playwright_worker.
 */
async function workerRequest<T = any>(
  runtime: BrowserRuntimeSettings,
  pathName: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  timeoutMs = 30_000,
): Promise<T> {
  if (!runtime.workerUrl) throw new Error('Browser worker URL is not configured');
  const base = runtime.workerUrl.endsWith('/') ? runtime.workerUrl : `${runtime.workerUrl}/`;
  const target = await assertSafeUrl(new URL(pathName.replace(/^\//, ''), base).toString());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(timeoutMs, 1000));
  try {
    const response = await fetch(target.toString(), {
      method,
      headers: {
        ...(runtime.workerToken ? { authorization: `Bearer ${runtime.workerToken}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const detail = parsed?.error?.message ?? parsed?.error ?? (text ? text.slice(0, 200) : '');
      throw new Error(`browser worker returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    return parsed as T;
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw new Error(`browser worker request timed out after ${timeoutMs}ms`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function browserHealth(force = false, orgId?: string | null) {
  const runtime = await resolveBrowserRuntime(orgId ?? null);
  let engines: EngineProbe[] = [];
  let workerError: string | null = null;
  let remote: any = null;
  if (runtime.adapter === 'playwright_worker') {
    try {
      remote = await workerRequest(runtime, 'v1/health', 'GET', undefined, Math.max(5000, config.browser.workerTimeoutMs));
      const remoteEngines = Array.isArray(remote?.engines) ? remote.engines : [];
      engines = remoteEngines
        .map((entry: any) => ({
          engine: sanitizeEngine(entry?.engine) ?? 'chromium',
          available: Boolean(entry?.available),
          version: entry?.version ? String(entry.version) : undefined,
          error: entry?.error ? String(entry.error) : undefined,
        }))
        .filter((entry: EngineProbe) => entry.available || Boolean(entry.error));
      if (!engines.length && remote?.activeEngine) {
        engines = [{ engine: sanitizeEngine(remote.activeEngine) ?? 'chromium', available: true, version: remote.activeVersion ? String(remote.activeVersion) : undefined }];
      }
      if (remote?.status === 'unavailable') workerError = 'Worker is reachable but no browser engine is available on it';
    } catch (error) {
      workerError = (error as Error).message.split('\n')[0].slice(0, 300);
      engines = runtime.enginePreference.map((engine) => ({ engine, available: false, error: workerError ?? undefined }));
    }
  } else {
    for (const name of runtime.enginePreference) {
      engines.push(await probeEngine(name, force, runtime));
    }
  }
  const active = engines.find((engine) => engine.available);
  const workerConfigured = runtime.adapter === 'playwright_worker';
  return {
    enabled: config.browser.enabled,
    status: !config.browser.enabled ? 'disabled' : active ? 'available' : 'unavailable',
    activeEngine: active?.engine ?? null,
    activeVersion: active?.version ?? null,
    engines,
    worker: workerConfigured
      ? {
          adapter: 'playwright_worker' as const,
          configured: Boolean(runtime.workerUrl),
          connected: !workerError && Boolean(active),
          error: workerError,
          activeRuns: typeof remote?.activeRuns === 'number' ? remote.activeRuns : null,
        }
      : null,
    runtime: {
      configured: runtime.configured,
      providerId: runtime.providerId,
      providerName: runtime.providerName,
      adapter: runtime.adapter,
      engine: runtime.enginePreference[0] ?? null,
      headless: runtime.headless,
      executablePathConfigured: Boolean(runtime.executablePath),
      remoteCdpConfigured: Boolean(runtime.remoteCdpUrl),
      workerUrlConfigured: Boolean(runtime.workerUrl),
      maxConcurrency: runtime.maxConcurrency,
      maxDurationMs: runtime.maxDurationMs,
      sessionTtlMinutes: runtime.sessionTtlMinutes,
      screenshotRetentionDays: runtime.screenshotRetentionDays,
    },
    limits: {
      maxDurationMs: runtime.maxDurationMs,
      maxSteps: config.browser.maxSteps,
      maxPages: config.browser.maxPages,
      maxDownloadBytes: config.browser.maxDownloadBytes,
      maxConcurrency: runtime.maxConcurrency,
      orgDailyRunLimit: config.browser.orgDailyRunLimit,
    },
    checkedAt: new Date().toISOString(),
  };
}

async function pickEngine(runtime: BrowserRuntimeSettings): Promise<BrowserEngineName> {
  if (runtime.adapter === 'playwright_cdp') {
    const probe = await probeEngine('chromium', true, runtime);
    if (!probe.available) {
      throw ApiError.upstream(`Browser CDP endpoint unavailable: ${probe.error ?? 'connection failed'}`);
    }
    return 'chromium';
  }
  for (const name of runtime.enginePreference) {
    const probe = await probeEngine(name, false, runtime);
    if (probe.available) return name;
  }
  for (const name of runtime.enginePreference) {
    const probe = await probeEngine(name, true, runtime);
    if (probe.available) return name;
  }
  throw ApiError.upstream(
    'Browser engine unavailable: no Playwright browser binary launched a page on this host. ' +
      'Install one with `npx playwright install chromium` (plus system deps), set BROWSER_ENGINES to an installed engine, or fix the configured browser provider.',
  );
}

/* -------------------------------------------------------------------------- */
/* URL safety (SSRF). Browser navigations must pass the same guard as HTTP.   */
/* -------------------------------------------------------------------------- */

/** Normalises a website domain allowlist into lowercase hostnames. */
export function normalizeAllowedDomains(input: unknown): string[] {
  const raw: string[] = Array.isArray(input)
    ? input.map((value) => String(value))
    : typeof input === 'string'
      ? input.split(/[,\s]+/)
      : [];
  const result: string[] = [];
  for (const entry of raw) {
    let value = entry.trim().toLowerCase();
    if (!value) continue;
    value = value.replace(/^\*\./, '');
    if (value.includes('://')) {
      try {
        value = new URL(value).hostname.toLowerCase();
      } catch {
        throw ApiError.badRequest(`Invalid allowed domain: ${entry}`);
      }
    }
    value = value.replace(/^\[|\]$/g, '').replace(/:\d+$/, '').replace(/\.$/, '');
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(value) && value !== '127.0.0.1' && value !== '::1') {
      throw ApiError.badRequest(`Invalid allowed domain: ${entry}`);
    }
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

function hostMatchesAllowed(hostname: string, allowedDomains: string[]): boolean {
  return allowedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

async function assertBrowserUrl(rawUrl: string, orgId: string, allowedDomains?: string[] | null): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw ApiError.badRequest(`Invalid browser URL: ${rawUrl}`);
  }
  if (url.protocol === 'data:' || url.protocol === 'about:') return url;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw ApiError.badRequest('Browser navigation is restricted to http(s) URLs');
  }
  const hostname = url.hostname.toLowerCase();
  // Local test site exception is explicit config (tests only), never implicit.
  const isTestLoopback =
    config.browser.allowTestSite && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1');
  if (!isTestLoopback) {
    // Always-public guard: ignores the SSRF_ALLOW_PRIVATE gateway bypass and
    // holds no mutable global state, so concurrent runs cannot race it.
    url = await assertPublicUrl(url.toString());
  }
  if (allowedDomains && allowedDomains.length && !hostMatchesAllowed(url.hostname.toLowerCase(), allowedDomains)) {
    throw ApiError.forbidden(
      `Navigation to ${hostname} is blocked: it is not in the allowed domains for this website`,
      'browser_domain_not_allowed',
    );
  }
  return url;
}

export interface WebsiteRuntimeContext {
  websiteId: string;
  allowedDomains: string[];
  defaultTimeoutMs: number;
  defaultAccountId: string | null;
  loginRequired: boolean;
  instructions: string | null;
}

async function loadWebsiteContext(orgId: string, websiteId: string): Promise<WebsiteRuntimeContext> {
  const row = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_websites WHERE id = $1 AND org_id = $2', [websiteId, orgId]);
    return rows[0] ?? null;
  });
  if (!row) throw ApiError.notFound('Website not found');
  return {
    websiteId: row.id,
    allowedDomains: normalizeAllowedDomains(row.allowed_domains ?? []),
    defaultTimeoutMs: clampInt(row.default_timeout_ms, 1000, 120_000, config.browser.defaultTimeoutMs),
    defaultAccountId: row.default_account_id ?? null,
    loginRequired: Boolean(row.login_required),
    instructions: row.instructions ?? null,
  };
}

/* -------------------------------------------------------------------------- */
/* Artifact storage                                                           */
/* -------------------------------------------------------------------------- */

function artifactDir(orgId: string, executionId?: string | null): string {
  return path.join(config.uploadDir, 'browser', orgId, executionId ?? 'adhoc');
}

/** Writes an artifact file under the tenant folder and records the DB row. */
async function persistArtifactBuffer(
  orgId: string,
  workflowId: string | null,
  executionId: string | null,
  kind: 'screenshot' | 'download',
  name: string,
  mimeType: string,
  buffer: Buffer,
): Promise<string> {
  const folder = kind === 'screenshot' ? 'screenshots' : 'downloads';
  const dir = path.join(artifactDir(orgId, executionId), folder);
  await fs.mkdir(dir, { recursive: true });
  const safeName = path.basename(name).replace(/[^a-z0-9._-]+/gi, '_') || kind;
  const fileName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}${kind === 'screenshot' && !safeName.toLowerCase().endsWith('.png') ? '.png' : ''}`;
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, buffer);
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO browser_artifacts (org_id, workflow_id, execution_id, kind, name, file_path, mime_type, size_bytes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [orgId, workflowId, executionId, kind, fileName, filePath, mimeType, buffer.length],
    );
    return rows[0]!.id;
  });
}

async function persistExtraction(
  orgId: string,
  workflowId: string | null,
  executionId: string | null,
  outputVariable: string | undefined,
  data: unknown,
  kind: string,
): Promise<void> {
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `INSERT INTO browser_extracted_data (org_id, workflow_id, execution_id, output_variable, kind, data)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [orgId, workflowId, executionId, outputVariable ?? null, kind, JSON.stringify(data ?? null)],
    );
    if (executionId) {
      await q.query(
        `INSERT INTO browser_artifacts (org_id, workflow_id, execution_id, kind, name, mime_type, size_bytes, data)
         VALUES ($1,$2,$3,'extraction',$4,'application/json',$5,$6)`,
        [orgId, workflowId, executionId, outputVariable ?? kind, Buffer.byteLength(JSON.stringify(data ?? null)), JSON.stringify(data ?? null)],
      );
    }
  });
}

async function storeScreenshot(
  opts: BrowserRunOptions,
  page: Page,
  name: string,
  fullPage: boolean,
): Promise<{ id: string | undefined; sizeBytes: number }> {
  if (opts.inlineArtifacts) {
    const buffer = await page.screenshot({ fullPage });
    if (!opts.collectedArtifacts) opts.collectedArtifacts = [];
    opts.collectedArtifacts.push({
      stepIndex: opts.currentStepIndex ?? 0,
      kind: 'screenshot',
      name: `${name.replace(/[^a-z0-9-_]+/gi, '_') || 'screenshot'}.png`,
      mimeType: 'image/png',
      buffer,
    });
    return { id: undefined, sizeBytes: buffer.length };
  }
  const buffer = await page.screenshot({ fullPage });
  const id = await persistArtifactBuffer(opts.orgId, opts.workflowId ?? null, opts.executionId ?? null, 'screenshot', name, 'image/png', buffer);
  return { id, sizeBytes: buffer.length };
}

async function storeDownload(
  opts: BrowserRunOptions,
  download: any,
  requestedName?: string,
): Promise<{ id: string | undefined; name: string; sizeBytes: number }> {
  const suggested = requestedName || String(download.suggestedFilename?.() ?? 'download') || 'download';
  const safeName = path.basename(String(suggested)).replace(/[^a-z0-9._-]+/gi, '_') || 'download';
  let buffer: Buffer;
  if (opts.inlineArtifacts) {
    const tmp = typeof download.path === 'function' ? await download.path().catch(() => null) : null;
    if (tmp) {
      buffer = await fs.readFile(tmp);
    } else if (typeof download.saveAs === 'function') {
      const dir = path.join(artifactDir(opts.orgId, opts.executionId), 'downloads');
      await fs.mkdir(dir, { recursive: true });
      const tmpPath = path.join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await download.saveAs(tmpPath);
      buffer = await fs.readFile(tmpPath);
      await fs.unlink(tmpPath).catch(() => {});
    } else {
      buffer = Buffer.alloc(0);
    }
  } else {
    const dir = path.join(artifactDir(opts.orgId, opts.executionId), 'downloads');
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${Date.now()}-${safeName}`);
    if (typeof download.path === 'function') {
      const tmp = await download.path().catch(() => null);
      if (tmp) await fs.copyFile(tmp, filePath);
      else if (!(await fs.stat(filePath).catch(() => null))) await download.saveAs(filePath).catch(() => {});
    } else if (typeof download.saveAs === 'function') {
      await download.saveAs(filePath);
    }
    buffer = await fs.readFile(filePath).catch(() => Buffer.alloc(0));
  }
  const sizeBytes = buffer.length;
  if (sizeBytes === 0) throw new Error('Download produced an empty file');
  if (sizeBytes > config.browser.maxDownloadBytes) {
    throw new Error(`Download exceeds the ${config.browser.maxDownloadBytes} byte limit and was rejected`);
  }
  if (opts.inlineArtifacts) {
    if (!opts.collectedArtifacts) opts.collectedArtifacts = [];
    opts.collectedArtifacts.push({
      stepIndex: opts.currentStepIndex ?? 0,
      kind: 'download',
      name: safeName,
      mimeType: 'application/octet-stream',
      buffer,
    });
    return { id: undefined, name: safeName, sizeBytes };
  }
  const id = await persistArtifactBuffer(opts.orgId, opts.workflowId ?? null, opts.executionId ?? null, 'download', safeName, 'application/octet-stream', buffer);
  return { id, name: safeName, sizeBytes };
}

async function storeExtraction(
  opts: BrowserRunOptions,
  outputVariable: string | undefined,
  data: unknown,
  kind: string,
): Promise<void> {
  if (opts.inlineArtifacts) {
    if (!opts.collectedExtractions) opts.collectedExtractions = [];
    opts.collectedExtractions.push({ outputVariable, kind, data });
    return;
  }
  await persistExtraction(opts.orgId, opts.workflowId ?? null, opts.executionId ?? null, outputVariable, data, kind);
}

/* -------------------------------------------------------------------------- */
/* Locators                                                                   */
/* -------------------------------------------------------------------------- */

function locatorFor(page: Page, step: BrowserStep): Locator {
  const selector = step.selector ?? '';
  const strategy = (step.locatorStrategy ?? 'css').toLowerCase();
  switch (strategy) {
    case 'role':
      return page.getByRole((step.role ?? '') as never, { name: step.accessibleName ?? step.text });
    case 'text':
      return page.getByText(step.text ?? selector);
    case 'label':
      return page.getByLabel(step.text ?? selector);
    case 'placeholder':
      return page.getByPlaceholder(step.text ?? selector);
    case 'testid':
      return page.getByTestId(selector);
    default:
      if (!selector) throw ApiError.badRequest('This browser step needs a selector');
      return page.locator(selector);
  }
}

/* -------------------------------------------------------------------------- */
/* Concurrency guard                                                          */
/* -------------------------------------------------------------------------- */

let activeRuns = 0;
const activeOrgRuns = new Map<string, number>();
const runWaiters: Array<() => void> = [];

async function acquireSlot(orgId: string, limit: number, orgLimit: number): Promise<void> {
  const effectiveLimit = Math.max(1, Math.round(limit));
  const effectiveOrgLimit = Math.max(1, Math.round(orgLimit));
  while (activeRuns >= effectiveLimit || (activeOrgRuns.get(orgId) ?? 0) >= effectiveOrgLimit) {
    await new Promise<void>((resolve) => runWaiters.push(resolve));
  }
  activeRuns += 1;
  activeOrgRuns.set(orgId, (activeOrgRuns.get(orgId) ?? 0) + 1);
}

function releaseSlot(orgId: string): void {
  activeRuns = Math.max(0, activeRuns - 1);
  const remaining = Math.max(0, (activeOrgRuns.get(orgId) ?? 1) - 1);
  if (remaining === 0) activeOrgRuns.delete(orgId);
  else activeOrgRuns.set(orgId, remaining);
  // Wake every waiter so each can re-check its own runtime and org limits.
  const waiters = runWaiters.splice(0);
  for (const wake of waiters) wake();
}

export function activeBrowserRuns(): number {
  return activeRuns;
}

export function activeBrowserRunsByOrg(): Record<string, number> {
  return Object.fromEntries(activeOrgRuns.entries());
}

/* -------------------------------------------------------------------------- */
/* Per-organization limits and quotas                                         */
/* -------------------------------------------------------------------------- */

export interface OrgBrowserLimits {
  maxConcurrent: number;
  dailyRunLimit: number;
  maxDurationMs: number | null;
}

export async function loadOrgLimits(orgId: string): Promise<OrgBrowserLimits> {
  const fallback: OrgBrowserLimits = {
    maxConcurrent: clampInt(config.browser.orgMaxConcurrency, 1, 20, 1),
    dailyRunLimit: Math.max(0, config.browser.orgDailyRunLimit),
    maxDurationMs: null,
  };
  try {
    const row = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query<any>(
        'SELECT max_concurrent, daily_run_limit, max_duration_ms FROM browser_org_limits WHERE org_id = $1',
        [orgId],
      );
      return rows[0] ?? null;
    });
    if (!row) return fallback;
    return {
      maxConcurrent: row.max_concurrent == null ? fallback.maxConcurrent : clampInt(row.max_concurrent, 1, 20, fallback.maxConcurrent),
      dailyRunLimit: row.daily_run_limit == null ? fallback.dailyRunLimit : clampInt(row.daily_run_limit, 0, 100_000, fallback.dailyRunLimit),
      maxDurationMs: row.max_duration_ms == null ? null : clampInt(row.max_duration_ms, 1000, 3_600_000, config.browser.maxDurationMs),
    };
  } catch {
    return fallback;
  }
}

export async function orgDailyUsage(orgId: string): Promise<{ used: number; limit: number }> {
  const limits = await loadOrgLimits(orgId);
  const rows = await withTenant({ orgId }, async (q) =>
    q.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM workflow_executions WHERE org_id = $1 AND started_at >= date_trunc('day', now())`,
      [orgId],
    ),
  );
  return { used: rows.rows[0]?.n ?? 0, limit: limits.dailyRunLimit };
}

async function assertOrgQuota(orgId: string): Promise<void> {
  const limits = await loadOrgLimits(orgId);
  if (limits.dailyRunLimit <= 0) return; // 0 means no daily cap for this workspace
  const rows = await withTenant({ orgId }, async (q) =>
    q.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM workflow_executions WHERE org_id = $1 AND started_at >= date_trunc('day', now())`,
      [orgId],
    ),
  );
  const used = rows.rows[0]?.n ?? 0;
  if (used >= limits.dailyRunLimit) {
    throw ApiError.tooMany(
      `Daily automation limit reached for this workspace (${limits.dailyRunLimit} runs per day). Try again later or raise the workspace limit.`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Extraction helpers                                                         */
/* -------------------------------------------------------------------------- */

async function extractTables(page: Page): Promise<Array<Array<Array<string>>>> {
  // NOTE: page-side code is passed as a string, never a closure. Playwright
  // serialises function source, and tsx/esbuild transpilation rewrites
  // closures (e.g. emitting a __name helper) which breaks in the page.
  return page.evaluate(`(() => {
    const tables = [];
    document.querySelectorAll('table').forEach((table) => {
      const rows = [];
      table.querySelectorAll('tr').forEach((tr) => {
        const cells = Array.from(tr.querySelectorAll('th,td')).map((cell) => (cell.textContent || '').trim().replace(/\\s+/g, ' '));
        if (cells.length) rows.push(cells);
      });
      if (rows.length) tables.push(rows);
    });
    return tables;
  })()`);
}

async function extractLinks(page: Page): Promise<Array<{ text: string; href: string }>> {
  return page.evaluate(`(() => {
    const seen = new Set();
    const links = [];
    document.querySelectorAll('a[href]').forEach((anchor) => {
      const href = anchor.href;
      const text = (anchor.textContent || '').trim().replace(/\s+/g, ' ');
      if (href && !seen.has(href)) {
        seen.add(href);
        links.push({ text, href });
      }
    });
    return links.slice(0, 500);
  })()`);
}

async function extractProducts(page: Page): Promise<Array<Record<string, string>>> {
  return page.evaluate(`(() => {
    const clean = (value) => String(value == null ? '' : value).trim().split(' ').join(' ');
    const isDigit = (ch) => ch >= '0' && ch <= '9';
    const isSpace = (ch) => ch === ' ' || ch.charCodeAt(0) === 9 || ch.charCodeAt(0) === 10 || ch.charCodeAt(0) === 13;
    const findPrice = (text) => {
      const currency = ['$', String.fromCharCode(163), String.fromCharCode(8364)];
      const codes = ['USD', 'EUR', 'GBP', 'ETB', 'birr'];
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (currency.indexOf(ch) !== -1) {
          let j = i + 1;
          if (isSpace(text[j])) j += 1;
          if (isDigit(text[j])) {
            let k = j;
            while (k < text.length && (isDigit(text[k]) || text[k] === '.' || text[k] === ',')) k += 1;
            return text.slice(i, k).trim();
          }
        }
        if (isDigit(ch)) {
          let k = i;
          while (k < text.length && (isDigit(text[k]) || text[k] === '.' || text[k] === ',')) k += 1;
          let m = k;
          if (isSpace(text[m])) m += 1;
          const rest = text.slice(m, m + 4).toUpperCase();
          for (const code of codes) {
            if (rest.indexOf(code.toUpperCase()) === 0) return text.slice(i, m + code.length);
          }
          i = k - 1;
        }
      }
      return null;
    };
    const candidates = new Map();
    const containers = Array.from(
      document.querySelectorAll('[class*="product" i],[class*="card" i],[class*="item" i],li,article'),
    );
    const seenContainers = new Set();
    for (const el of containers.slice(0, 300)) {
      if (seenContainers.has(el)) continue;
      seenContainers.add(el);
      // A wrapper section holding several cards — let the card itself match.
      if (el.querySelectorAll('h1,h2,h3,h4').length > 1) continue;
      const text = clean(el.textContent);
      if (!text || text.length > 600) continue;
      const price = findPrice(text);
      if (!price) continue;
      const heading = el.querySelector('h1,h2,h3,h4,[class*="name" i],[class*="title" i]');
      const anchor = el.querySelector('a[href]');
      const name = clean(heading && heading.textContent) || clean(anchor && anchor.textContent);
      if (!name || name === price) continue;
      const key = name + '|||' + price;
      if (!candidates.has(key)) {
        candidates.set(key, { name, price: price.trim(), link: (anchor && anchor.href) || '' });
      }
    }
    return Array.from(candidates.values());
  })()`);
}

async function extractPageStructured(page: Page, selector?: string) {
  const scope = selector ? page.locator(selector).first() : page.locator('body');
  const [text, headings, links, tables, images, metadata, products] = await Promise.all([
    scope.innerText({ timeout: 5000 }).catch(() => ''),
    page.evaluate(`Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((h) => ({
        level: h.tagName.toLowerCase(),
        text: (h.textContent || '').trim().replace(/\s+/g, ' '),
      }))`),
    extractLinks(page),
    extractTables(page),
    page.evaluate(`Array.from(document.querySelectorAll('img')).slice(0, 200).map((img) => ({
        src: img.currentSrc || img.src || '',
        alt: img.alt || '',
      }))`),
    pageMetadata(page),
    extractProducts(page),
  ]);
  return {
    text: text.slice(0, 50_000),
    headings,
    links,
    tables,
    images,
    metadata,
    products,
  };
}

async function pageMetadata(page: Page) {
  return page.evaluate(`(() => {
    const meta = (name) => {
      const el = document.querySelector('meta[name="' + name + '"],meta[property="' + name + '"]');
      return el ? el.getAttribute('content') : null;
    };
    const canonicalEl = document.querySelector('link[rel="canonical"]');
    return {
      title: document.title,
      description: meta('description') || meta('og:description'),
      canonical: canonicalEl ? canonicalEl.getAttribute('href') : null,
      language: document.documentElement.lang || null,
      openGraph: {
        title: meta('og:title'),
        type: meta('og:type'),
        url: meta('og:url'),
      },
    };
  })()`);
}

/* -------------------------------------------------------------------------- */
/* Step execution                                                             */
/* -------------------------------------------------------------------------- */

async function executeStep(
  page: Page,
  context: BrowserContext,
  step: BrowserStep,
  opts: BrowserRunOptions,
  outputs: Record<string, unknown>,
): Promise<{ detail: string; screenshotArtifactId?: string; downloadArtifactId?: string }> {
  const timeoutMs = Math.min(Math.max(step.timeoutMs ?? opts.defaultTimeoutMs ?? config.browser.defaultTimeoutMs, 100), 120_000);
  const action = step.action.toLowerCase().replace(/-/g, '_');
  const setOutput = (value: unknown) => {
    if (step.outputVariable) outputs[step.outputVariable] = value;
  };

  switch (action) {
    case 'open_url':
    case 'navigate':
    case 'goto':
    case 'open': {
      const target = step.url ?? step.value ?? '';
      if (!target) throw new Error('open_url step needs a url');
      const url = await assertBrowserUrl(target, opts.orgId, opts.allowedDomains);
      await page.goto(url.toString(), {
        waitUntil: (step.waitUntil as any) ?? 'domcontentloaded',
        timeout: timeoutMs,
      });
      return { detail: `Opened ${page.url()} — ${await page.title()}` };
    }
    case 'reload':
      await page.reload({ waitUntil: (step.waitUntil as any) ?? 'domcontentloaded', timeout: timeoutMs });
      return { detail: `Reloaded ${page.url()}` };
    case 'go_back':
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
      return { detail: `Back to ${page.url()}` };
    case 'go_forward':
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
      return { detail: `Forward to ${page.url()}` };
    case 'click': {
      const locator = locatorFor(page, step);
      await locator.first().click({ timeout: timeoutMs });
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      return { detail: `Clicked ${step.selector ?? step.text ?? ''}` };
    }
    case 'fill':
    case 'enter_text': {
      const locator = locatorFor(page, step);
      await locator.first().fill(step.value ?? step.text ?? '', { timeout: timeoutMs });
      return { detail: `Filled ${step.selector ?? ''}` };
    }
    case 'type': {
      const locator = locatorFor(page, step);
      await locator.first().pressSequentially(step.text ?? step.value ?? '', { timeout: timeoutMs });
      return { detail: `Typed into ${step.selector ?? ''}` };
    }
    case 'select_option':
    case 'select': {
      const locator = locatorFor(page, step);
      const option = step.label ? { label: step.label } : { value: step.value ?? '' };
      await locator.first().selectOption(option as any, { timeout: timeoutMs });
      return { detail: `Selected ${step.label ?? step.value ?? ''}` };
    }
    case 'check':
      await locatorFor(page, step).first().check({ timeout: timeoutMs });
      return { detail: `Checked ${step.selector ?? ''}` };
    case 'uncheck':
      await locatorFor(page, step).first().uncheck({ timeout: timeoutMs });
      return { detail: `Unchecked ${step.selector ?? ''}` };
    case 'press':
    case 'press_key': {
      if (!step.key) throw new Error('press step needs a key');
      if (step.selector) await locatorFor(page, step).first().press(step.key, { timeout: timeoutMs });
      else await page.keyboard.press(step.key);
      return { detail: `Pressed ${step.key}` };
    }
    case 'hover':
      await locatorFor(page, step).first().hover({ timeout: timeoutMs });
      return { detail: `Hovered ${step.selector ?? ''}` };
    case 'scroll': {
      if (step.selector) {
        await locatorFor(page, step).first().scrollIntoViewIfNeeded({ timeout: timeoutMs });
        return { detail: `Scrolled ${step.selector} into view` };
      }
      await page.mouse.wheel(step.x ?? 0, step.y ?? 800);
      return { detail: 'Scrolled page' };
    }
    case 'wait':
    case 'wait_ms': {
      const ms = Math.min(Math.max(step.timeoutMs ?? 1000, 0), 30_000);
      await page.waitForTimeout(ms);
      return { detail: `Waited ${ms}ms` };
    }
    case 'wait_for_selector':
    case 'wait_for_element': {
      const locator = locatorFor(page, step);
      await locator.first().waitFor({ state: (step.state as any) ?? 'visible', timeout: timeoutMs });
      return { detail: `Element ${step.state ?? 'visible'}: ${step.selector ?? ''}` };
    }
    case 'wait_for_navigation':
      await page.waitForURL(step.url ?? '**', { timeout: timeoutMs }).catch(async () => {
        await page.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
      });
      return { detail: `Now at ${page.url()}` };
    case 'wait_for_network_idle':
      await page.waitForLoadState('networkidle', { timeout: timeoutMs });
      return { detail: 'Network idle' };
    case 'assert_title': {
      const title = await page.title();
      if (step.expected && title !== step.expected) throw new Error(`Expected title "${step.expected}", got "${title}"`);
      setOutput(title);
      return { detail: `Title: ${title}` };
    }
    case 'assert_text': {
      const text = await page.locator('body').innerText({ timeout: timeoutMs });
      if (step.expected && !text.includes(step.expected)) throw new Error(`Page text does not contain "${step.expected}"`);
      setOutput(text.slice(0, 50_000));
      return { detail: `Text assertion passed (${text.length} chars)` };
    }
    case 'get_title':
    case 'page_title':
    case 'get_page_title': {
      const title = await page.title();
      setOutput(title);
      return { detail: `Title: ${title}` };
    }
    case 'get_url':
    case 'page_url':
    case 'get_page_url': {
      setOutput(page.url());
      return { detail: `URL: ${page.url()}` };
    }
    case 'is_visible': {
      const visible = await locatorFor(page, step).first().isVisible().catch(() => false);
      setOutput(visible);
      if (step.expected === 'true' && !visible) throw new Error(`Expected ${step.selector} to be visible`);
      return { detail: `${step.selector ?? ''} visible=${visible}` };
    }
    case 'extract_text':
    case 'get_text': {
      const text = step.selector
        ? await locatorFor(page, step).first().innerText({ timeout: timeoutMs })
        : await page.locator('body').innerText({ timeout: timeoutMs });
      setOutput(text.slice(0, 50_000));
      await storeExtraction(opts, step.outputVariable, text.slice(0, 50_000), 'text');
      return { detail: `Extracted ${text.length} chars of text` };
    }
    case 'extract_html':
    case 'get_html': {
      const html = step.selector
        ? await locatorFor(page, step).first().innerHTML({ timeout: timeoutMs })
        : await page.content();
      setOutput(html.slice(0, 50_000));
      return { detail: `Extracted ${html.length} chars of HTML` };
    }
    case 'extract_links':
    case 'get_links': {
      const links = await extractLinks(page);
      setOutput(links);
      await storeExtraction(opts, step.outputVariable, links, 'links');
      return { detail: `Found ${links.length} links` };
    }
    case 'extract_tables':
    case 'get_tables': {
      const tables = await extractTables(page);
      setOutput(tables);
      await storeExtraction(opts, step.outputVariable, tables, 'tables');
      return { detail: `Found ${tables.length} tables` };
    }
    case 'extract_products': {
      const products = await extractProducts(page);
      setOutput(products);
      await storeExtraction(opts, step.outputVariable, products, 'products');
      return { detail: `Found ${products.length} products` };
    }
    case 'extract_metadata':
    case 'get_metadata': {
      const metadata = await pageMetadata(page) as any;
      setOutput(metadata);
      await storeExtraction(opts, step.outputVariable, metadata, 'metadata');
      return { detail: `Metadata: ${metadata.title}` };
    }
    case 'extract_page':
    case 'scrape_page': {
      const extracted = await extractPageStructured(page, step.selector);
      setOutput(extracted);
      await storeExtraction(opts, step.outputVariable, extracted, 'page');
      return {
        detail: `Scraped page: ${extracted.text.length} chars, ${extracted.links.length} links, ${extracted.tables.length} tables, ${extracted.products.length} products`,
      };
    }
    case 'get_element_attributes': {
      const attributes = await locatorFor(page, step)
        .first()
        .evaluate(`(el) => {
          const out = {};
          for (const attr of Array.from(el.attributes)) out[attr.name] = attr.value;
          return out;
        }`) as unknown as Promise<Record<string, string>>;
      setOutput(attributes);
      return { detail: `Attributes: ${Object.keys(attributes).join(', ')}` };
    }
    case 'screenshot':
    case 'take_screenshot': {
      const shot = await storeScreenshot(opts, page, step.outputVariable ?? 'screenshot', Boolean(step.fullPage));
      setOutput({ artifactId: shot.id, sizeBytes: shot.sizeBytes });
      return { detail: `Screenshot stored (${shot.sizeBytes} bytes)`, screenshotArtifactId: shot.id };
    }
    case 'download_file':
    case 'download': {
      const locator = locatorFor(page, step);
      const downloadPromise = page.waitForEvent('download', { timeout: timeoutMs });
      await locator.first().click({ timeout: timeoutMs });
      const download = await downloadPromise;
      const stored = await storeDownload(opts, download, step.downloadName);
      setOutput({ artifactId: stored.id, name: stored.name, sizeBytes: stored.sizeBytes });
      return { detail: `Downloaded ${stored.name} (${stored.sizeBytes} bytes)`, downloadArtifactId: stored.id };
    }
    case 'upload_file':
    case 'upload': {
      if (!step.filePath) throw new Error('upload_file step needs a filePath (workspace file)');
      const resolved = resolveWorkspaceFile(opts.orgId, step.filePath);
      await locatorFor(page, step).first().setInputFiles(resolved, { timeout: timeoutMs });
      return { detail: `Uploaded ${path.basename(resolved)}` };
    }
    case 'submit': {
      // Wait for the navigation a real form submission triggers, so later steps
      // see the resulting page instead of the page being left.
      const navigation = page
        .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 10_000) })
        .catch(() => null);
      if (step.selector) {
        await locatorFor(page, step).first().press('Enter').catch(async () => {
          await locatorFor(page, step).first().click({ timeout: timeoutMs });
        });
      } else {
        await page.keyboard.press('Enter');
      }
      const navigated = await navigation;
      if (!navigated) await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      return { detail: `Submitted (Enter)${navigated ? ` — navigated to ${page.url()}` : ''}` };
    }
    case 'new_page': {
      const target = step.url ?? step.value;
      if (target) {
        const url = await assertBrowserUrl(target, opts.orgId, opts.allowedDomains);
        await context.newPage().then((p) => p.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: timeoutMs }));
      } else {
        await context.newPage();
      }
      return { detail: `Opened new page (${context.pages().length} pages in context)` };
    }
    case 'evaluate_js':
    case 'execute_js': {
      // Deliberately restricted: a single expression, no function bodies that
      // could exfiltrate storage, and the result is treated as untrusted data.
      const expression = step.expression ?? step.value ?? '';
      if (!expression.trim()) throw new Error('evaluate_js step needs an expression');
      if (/localStorage|sessionStorage|document\.cookie|fetch\(|XMLHttpRequest|eval\(|Function\(/.test(expression)) {
        throw ApiError.forbidden('evaluate_js expressions may not access storage, cookies, or the network.', 'browser_js_forbidden');
      }
      const value = await page.evaluate(`(expr) => eval(expr)`, expression);
      setOutput(value);
      return { detail: `JS evaluated: ${JSON.stringify(value)?.slice(0, 200) ?? 'undefined'}` };
    }
    default:
      throw new Error(`Unknown browser action: ${step.action}`);
  }
}

function resolveWorkspaceFile(orgId: string, filePath: string): string {
  const base = path.resolve(config.uploadDir, orgId);
  const resolved = path.resolve(config.uploadDir, filePath);
  if (!resolved.startsWith(base)) {
    throw ApiError.forbidden('Upload files must live in this workspace upload area.', 'browser_path_outside_workspace');
  }
  return resolved;
}

/* -------------------------------------------------------------------------- */
/* Runner                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Runs browser steps. When the effective runtime adapter is playwright_worker
 * the work is sent to the separate worker service; otherwise it runs here.
 */
export async function runBrowserSteps(steps: BrowserStep[], opts: BrowserRunOptions): Promise<BrowserRunResult> {
  const runtime = await resolveBrowserRuntime(opts.orgId);
  if (runtime.adapter === 'playwright_worker') {
    return runBrowserStepsOnWorker(runtime, steps, opts);
  }
  return runBrowserStepsWithRuntime(steps, opts, runtime, Boolean(opts.inlineArtifacts));
}

/** Always runs on this host, even when a worker URL is configured. Used by the worker itself. */
export async function runBrowserStepsLocal(steps: BrowserStep[], opts: BrowserRunOptions): Promise<BrowserRunResult> {
  const base = baseBrowserRuntime();
  const localRuntime: BrowserRuntimeSettings = {
    ...base,
    adapter: base.adapter === 'playwright_cdp' ? 'playwright_cdp' : 'playwright_local',
    workerUrl: null,
    workerToken: null,
  };
  return runBrowserStepsWithRuntime(steps, { ...opts, skipOrgLimits: true }, localRuntime, Boolean(opts.inlineArtifacts));
}

async function runBrowserStepsOnWorker(
  runtime: BrowserRuntimeSettings,
  steps: BrowserStep[],
  opts: BrowserRunOptions,
): Promise<BrowserRunResult> {
  const startedAt = new Date().toISOString();
  try {
    if (!config.browser.enabled) throw new Error('Browser automation is disabled on this host (BROWSER_ENABLED=0)');
    if (steps.length > config.browser.maxSteps) {
      throw new Error(`Browser workflow has ${steps.length} steps; the limit is ${config.browser.maxSteps}`);
    }
    await assertOrgQuota(opts.orgId);
    const websiteId = opts.websiteId ?? steps.find((step) => step.websiteId)?.websiteId ?? null;
    const website = websiteId ? await loadWebsiteContext(opts.orgId, websiteId) : null;
    const allowedDomains = opts.allowedDomains ?? website?.allowedDomains;
    const defaultTimeoutMs = opts.defaultTimeoutMs ?? website?.defaultTimeoutMs;
    const accountId = opts.sessionRowId ?? website?.defaultAccountId ?? null;
    const storageState = accountId ? await loadStorageState(opts.orgId, accountId) : undefined;
    const maxDurationMs = Math.min(
      opts.maxDurationMs ?? runtime.maxDurationMs,
      (await loadOrgLimits(opts.orgId)).maxDurationMs ?? runtime.maxDurationMs,
    );
    const remote = await workerRequest<any>(
      runtime,
      'v1/run',
      'POST',
      {
        steps,
        options: {
          orgId: opts.orgId,
          initialUrl: opts.initialUrl,
          viewport: opts.viewport,
          maxDurationMs,
          allowedDomains,
          defaultTimeoutMs,
          websiteId,
          restoreStorageState: storageState,
          collectSessionState: Boolean(opts.saveSessionRowId),
        },
      },
      maxDurationMs + Math.max(config.browser.workerTimeoutMs, 15_000),
    );
    const result: BrowserRunResult = {
      status: remote?.status === 'success' || remote?.status === 'cancelled' || remote?.status === 'timed_out' ? remote.status : 'failed',
      engine: sanitizeEngine(remote?.engine),
      steps: Array.isArray(remote?.steps) ? remote.steps : [],
      outputs: remote?.outputs && typeof remote.outputs === 'object' ? remote.outputs : {},
      error: remote?.error ? String(remote.error).slice(0, 800) : undefined,
      startedAt: remote?.startedAt ?? startedAt,
      finishedAt: remote?.finishedAt ?? new Date().toISOString(),
    };
    // Persist artifacts returned by the worker under this tenant.
    for (const artifact of Array.isArray(remote?.artifacts) ? remote.artifacts : []) {
      const kind = artifact?.kind === 'download' ? 'download' : 'screenshot';
      const buffer = Buffer.from(String(artifact?.base64 ?? ''), 'base64');
      if (!buffer.length) continue;
      const artifactId = await persistArtifactBuffer(
        opts.orgId,
        opts.workflowId ?? null,
        opts.executionId ?? null,
        kind,
        String(artifact?.name ?? kind),
        String(artifact?.mimeType ?? (kind === 'screenshot' ? 'image/png' : 'application/octet-stream')),
        buffer,
      );
      const step = result.steps.find((entry) => entry.index === Number(artifact?.stepIndex));
      if (step) {
        if (kind === 'screenshot') step.screenshotArtifactId = step.screenshotArtifactId ?? artifactId;
        else step.downloadArtifactId = step.downloadArtifactId ?? artifactId;
      }
    }
    for (const extraction of Array.isArray(remote?.extractions) ? remote.extractions : []) {
      await persistExtraction(
        opts.orgId,
        opts.workflowId ?? null,
        opts.executionId ?? null,
        extraction?.outputVariable,
        extraction?.data,
        String(extraction?.kind ?? 'extraction'),
      );
    }
    if (result.status === 'success' && opts.saveSessionRowId && remote?.storageState) {
      await saveStorageState(opts.orgId, opts.saveSessionRowId, remote.storageState);
    }
    return result;
  } catch (error) {
    const message = (error as Error).message.split('\n')[0]?.slice(0, 800) ?? 'unknown error';
    return {
      status: 'failed',
      engine: null,
      steps: [],
      outputs: {},
      error: `Browser worker error: ${message}`,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }
}

async function runBrowserStepsWithRuntime(
  steps: BrowserStep[],
  opts: BrowserRunOptions,
  runtime: BrowserRuntimeSettings,
  inlineMode: boolean,
): Promise<BrowserRunResult> {
  const startedAt = new Date().toISOString();
  const deadline = (maxDurationMs: number) => Date.now() + maxDurationMs;
  const stepResults: BrowserStepResult[] = [];
  const outputs: Record<string, unknown> = {};
  let engine: BrowserEngineName | null = null;
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let status: BrowserRunResult['status'] = 'success';
  let errorMessage: string | undefined;
  let collectedArtifacts: CollectedArtifact[] = [];
  let collectedExtractions: CollectedExtraction[] = [];
  let sessionStateOut: unknown = undefined;
  let maxDurationMs = opts.maxDurationMs ?? runtime.maxDurationMs;
  let allowedDomains = opts.allowedDomains;
  let defaultTimeoutMs = opts.defaultTimeoutMs;
  let accountId = opts.sessionRowId ?? null;
  const dbMode = !opts.skipOrgLimits;
  const orgLimits: OrgBrowserLimits = dbMode
    ? await loadOrgLimits(opts.orgId)
    : { maxConcurrent: Math.max(1, config.browser.orgMaxConcurrency), dailyRunLimit: 0, maxDurationMs: null };

  await acquireSlot(opts.orgId, runtime.maxConcurrency, orgLimits.maxConcurrent);
  let endDeadline = deadline(maxDurationMs);
  try {
    if (!config.browser.enabled) throw new Error('Browser automation is disabled on this host (BROWSER_ENABLED=0)');
    if (steps.length > config.browser.maxSteps) {
      throw new Error(`Browser workflow has ${steps.length} steps; the limit is ${config.browser.maxSteps}`);
    }
    if (dbMode) await assertOrgQuota(opts.orgId);
    maxDurationMs = Math.min(opts.maxDurationMs ?? orgLimits.maxDurationMs ?? runtime.maxDurationMs, runtime.maxDurationMs);
    endDeadline = Date.now() + maxDurationMs;
    const websiteId = opts.websiteId ?? steps.find((step) => step.websiteId)?.websiteId ?? null;
    if (websiteId && dbMode) {
      const website = await loadWebsiteContext(opts.orgId, websiteId);
      allowedDomains = allowedDomains ?? website.allowedDomains;
      defaultTimeoutMs = defaultTimeoutMs ?? website.defaultTimeoutMs;
      accountId = accountId ?? website.defaultAccountId;
    }
    engine = await pickEngine(runtime);
    const { browser: launched } = await launchEngine(engine, runtime);
    browser = launched;

    const runOpts: BrowserRunOptions = {
      ...opts,
      allowedDomains,
      defaultTimeoutMs,
      inlineArtifacts: inlineMode,
      collectedArtifacts: [],
      collectedExtractions: [],
    };
    let storageState: unknown = opts.restoreStorageState;
    if (storageState === undefined && accountId && dbMode) {
      storageState = await loadStorageState(opts.orgId, accountId);
    }
    context = await browser.newContext({
      viewport: opts.viewport ?? { width: 1280, height: 800 },
      acceptDownloads: true,
      storageState: storageState as any,
    });
    context.setDefaultTimeout(defaultTimeoutMs ?? config.browser.defaultTimeoutMs);
    // Re-validate every navigation (including redirects and target=_blank
    // popups) against the SSRF and domain-allowlist guard before it leaves
    // the browser.
    context.route('**/*', async (route) => {
      const request = route.request();
      if (request.resourceType() === 'document') {
        try {
          await assertBrowserUrl(request.url(), opts.orgId, allowedDomains);
        } catch {
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
    const page = await context.newPage();

    if (opts.initialUrl) {
      const url = await assertBrowserUrl(opts.initialUrl, opts.orgId, allowedDomains);
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: defaultTimeoutMs ?? config.browser.defaultTimeoutMs });
    }

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]!;
      if (Date.now() > endDeadline) {
        status = 'timed_out';
        errorMessage = `Browser execution exceeded the ${maxDurationMs}ms limit at step ${index + 1}`;
        stepResults.push({
          index,
          action: step.action,
          status: 'error',
          detail: errorMessage,
          durationMs: 0,
        });
        break;
      }
      if (opts.isCancelled && (await opts.isCancelled())) {
        status = 'cancelled';
        errorMessage = 'Execution cancelled by user';
        break;
      }
      const stepStarted = Date.now();
      runOpts.currentStepIndex = index;
      if (opts.onProgress) {
        await opts.onProgress({ stepIndex: index, totalSteps: steps.length, action: step.action, message: 'running' }).catch(() => {});
      }
      try {
        const outcome = await executeStep(page, context, step, runOpts, outputs);
        stepResults.push({
          index,
          action: step.action,
          selector: step.selector,
          status: 'ok',
          detail: outcome.detail,
          url: page.url(),
          title: await page.title().catch(() => undefined),
          outputVariable: step.outputVariable,
          screenshotArtifactId: outcome.screenshotArtifactId,
          downloadArtifactId: outcome.downloadArtifactId,
          durationMs: Date.now() - stepStarted,
        });
      } catch (stepError) {
        const message = (stepError as Error).message;
        status = message.toLowerCase().includes('timed out') || message.toLowerCase().includes('timeout') ? 'timed_out' : 'failed';
        errorMessage = `${step.action}: ${message.slice(0, 500)}`;
        stepResults.push({
          index,
          action: step.action,
          selector: step.selector,
          status: 'error',
          detail: errorMessage,
          url: page.url().includes('about:') ? undefined : page.url(),
          durationMs: Date.now() - stepStarted,
        });
        break;
      }
    }
    collectedArtifacts = runOpts.collectedArtifacts ?? [];
    collectedExtractions = runOpts.collectedExtractions ?? [];

    if (status === 'success' && context && (opts.saveSessionRowId || opts.collectSessionState)) {
      const state = await context.storageState();
      if (inlineMode || opts.collectSessionState) sessionStateOut = state;
      if (!inlineMode && opts.saveSessionRowId) {
        await saveStorageState(opts.orgId, opts.saveSessionRowId, state);
      }
    }
  } catch (error) {
    if (status === 'success') {
      const message = (error as Error).message;
      status = 'failed';
      errorMessage = message.slice(0, 800);
    }
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    releaseSlot(opts.orgId);
  }

  return {
    status,
    engine,
    steps: stepResults,
    outputs,
    error: errorMessage,
    startedAt,
    finishedAt: new Date().toISOString(),
    ...(inlineMode || opts.inlineArtifacts
      ? { artifacts: collectedArtifacts, extractions: collectedExtractions, ...(sessionStateOut !== undefined ? { storageState: sessionStateOut } : {}) }
      : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Interactive sessions (agent tools): one live browser per conversation.     */
/* -------------------------------------------------------------------------- */

interface LiveSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  orgId: string;
  engine: BrowserEngineName;
  allowedDomains?: string[];
  defaultTimeoutMs: number;
  ttlMs: number;
  lastUsedAt: number;
  createdAt: number;
}

const liveSessions = new Map<string, LiveSession>();

function sessionKey(orgId: string, conversationId: string | null, explicit?: string, websiteId?: string | null): string {
  return explicit ?? `${orgId}:${conversationId ?? 'default'}${websiteId ? `:${websiteId}` : ''}`;
}

async function getLiveSession(
  orgId: string,
  conversationId: string | null,
  explicitSessionId?: string,
  initialUrl?: string,
  extra: {
    websiteId?: string | null;
    accountId?: string | null;
    localBase?: boolean;
    context?: { websiteId?: string | null; allowedDomains?: string[]; defaultTimeoutMs?: number; restoreStorageState?: unknown };
  } = {},
): Promise<{ session: LiveSession; key: string }> {
  const resolvedWebsiteId = extra.context?.websiteId ?? extra.websiteId ?? null;
  const key = sessionKey(orgId, conversationId, explicitSessionId, resolvedWebsiteId);
  const website = !extra.localBase && extra.websiteId ? await loadWebsiteContext(orgId, extra.websiteId) : null;
  const allowedDomains = extra.context?.allowedDomains ?? website?.allowedDomains;
  const defaultTimeoutMs = extra.context?.defaultTimeoutMs ?? website?.defaultTimeoutMs ?? config.browser.defaultTimeoutMs;
  const accountId = extra.localBase ? null : extra.accountId ?? website?.defaultAccountId ?? null;
  const existing = liveSessions.get(key);
  if (existing && existing.orgId === orgId && Date.now() - existing.lastUsedAt < existing.ttlMs && !existing.page.isClosed()) {
    existing.lastUsedAt = Date.now();
    return { session: existing, key };
  }
  if (existing) {
    await closeLiveSession(key).catch(() => {});
  }
  const runtime = extra.localBase ? { ...baseBrowserRuntime(), adapter: 'playwright_local' as const, workerUrl: null, workerToken: null } : await resolveBrowserRuntime(orgId);
  const engine = await pickEngine(runtime);
  const { browser } = await launchEngine(engine, runtime);
  const storageState =
    extra.context && extra.context.restoreStorageState !== undefined
      ? extra.context.restoreStorageState
      : accountId
        ? await loadStorageState(orgId, accountId)
        : undefined;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    acceptDownloads: true,
    storageState: storageState as any,
  });
  context.setDefaultTimeout(defaultTimeoutMs);
  const ttlMs = runtime.sessionTtlMinutes * 60_000;
  const page = await context.newPage();
  const session: LiveSession = {
    browser,
    context,
    page,
    orgId,
    engine,
    allowedDomains,
    defaultTimeoutMs,
    ttlMs,
    lastUsedAt: Date.now(),
    createdAt: Date.now(),
  };
  liveSessions.set(key, session);
  if (initialUrl) {
    try {
      const url = await assertBrowserUrl(initialUrl, orgId, allowedDomains);
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: defaultTimeoutMs });
    } catch (error) {
      await closeLiveSession(key).catch(() => {});
      throw error;
    }
  }
  return { session, key };
}

export async function closeLiveSession(key: string): Promise<boolean> {
  const session = liveSessions.get(key);
  if (!session) return false;
  liveSessions.delete(key);
  await session.context.close().catch(() => {});
  await session.browser.close().catch(() => {});
  return true;
}

export async function purgeExpiredLiveSessions(): Promise<number> {
  let purged = 0;
  for (const [key, session] of Array.from(liveSessions.entries())) {
    if (Date.now() - session.lastUsedAt > session.ttlMs || session.page.isClosed()) {
      await closeLiveSession(key).catch(() => {});
      purged += 1;
    }
  }
  return purged;
}

/**
 * One browser action for the agent tool surface. Each call is a short,
 * supervised step against the conversation's live browser; long multi-step
 * work belongs in workflows (browser_execute_workflow).
 */
export async function runAgentBrowserAction(
  orgId: string,
  conversationId: string | null,
  action: string,
  args: Record<string, any>,
  options: {
    inlineArtifacts?: boolean;
    localOnly?: boolean;
    context?: { websiteId?: string | null; allowedDomains?: string[]; defaultTimeoutMs?: number; restoreStorageState?: unknown };
  } = {},
): Promise<Record<string, unknown>> {
  await purgeExpiredLiveSessions().catch(() => {});
  const normalized = action.toLowerCase().replace(/^browser[_.\-]/, '');

  if (!options.localOnly) {
    const runtime = await resolveBrowserRuntime(orgId);
    if (runtime.adapter === 'playwright_worker') {
      try {
        // Resolve website allowlist and account state here (the worker has no database).
        const context: Record<string, unknown> = {};
        if (args.websiteId) {
          const website = await loadWebsiteContext(orgId, String(args.websiteId));
          context.websiteId = website.websiteId;
          context.allowedDomains = website.allowedDomains;
          context.defaultTimeoutMs = website.defaultTimeoutMs;
          const account = args.accountId ? String(args.accountId) : website.defaultAccountId;
          if (account) context.restoreStorageState = await loadStorageState(orgId, account);
        } else if (args.accountId) {
          context.restoreStorageState = await loadStorageState(orgId, String(args.accountId));
        }
        const remote = await workerRequest<any>(
          runtime,
          'v1/agent-action',
          'POST',
          { orgId, conversationId, action, args, context },
          Math.max(Number(args.timeoutMs ?? config.browser.defaultTimeoutMs), 5000) + config.browser.workerTimeoutMs + 30_000,
        );
        const returnRemote = await persistAgentWorkerResult(orgId, remote);
        return returnRemote;
      } catch (error) {
        throw ApiError.upstream(`Browser worker error: ${(error as Error).message.split('\n')[0]?.slice(0, 400)}`);
      }
    }
  }

  if (normalized === 'close') {
    const websiteId = options.context?.websiteId ?? (args.websiteId ? String(args.websiteId) : null);
    const closed = await closeLiveSession(sessionKey(orgId, conversationId, args.sessionId, websiteId));
    return { closed, message: closed ? 'Browser session closed.' : 'No live browser session for this conversation.' };
  }

  const initialUrl = normalized === 'open' || normalized === 'navigate' ? String(args.url ?? '') : undefined;
  if ((normalized === 'open' || normalized === 'navigate') && !initialUrl) {
    throw ApiError.badRequest('browser.open needs a url');
  }
  const { session, key } = await getLiveSession(orgId, conversationId, args.sessionId, initialUrl, {
    websiteId: args.websiteId ? String(args.websiteId) : null,
    accountId: args.accountId ? String(args.accountId) : null,
    localBase: options.localOnly,
    context: options.context,
  });
  const page = session.page;
  const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? session.defaultTimeoutMs), 100), 120_000);
  // Agent tools have no outputVariable in their args; always capture the
  // result under a stable key so callers (LLM) actually receive the data.
  const OUTPUT_KEYS: Record<string, string> = {
    get_title: 'title', get_page_title: 'title', page_title: 'title',
    get_url: 'url', get_page_url: 'url', page_url: 'url',
    get_text: 'text', extract_text: 'text',
    get_html: 'html', extract_html: 'html',
    get_links: 'links', extract_links: 'links',
    get_tables: 'tables', extract_tables: 'tables',
    extract_products: 'products',
    get_metadata: 'metadata', extract_metadata: 'metadata',
    extract_page: 'page', scrape_page: 'page',
    get_element_attributes: 'attributes',
    is_visible: 'visible',
    assert_title: 'title', assert_text: 'text',
    evaluate_js: 'value', execute_js: 'value',
  };
  const step: BrowserStep = {
    action: normalized === 'open' ? 'open_url' : normalized,
    selector: args.selector,
    url: normalized === 'open' ? undefined : args.url,
    value: args.value,
    text: args.text,
    label: args.label,
    key: args.key,
    checked: args.checked,
    locatorStrategy: args.locatorStrategy,
    role: args.role,
    accessibleName: args.accessibleName,
    timeoutMs,
    fullPage: Boolean(args.fullPage),
    x: args.x,
    y: args.y,
    filePath: args.filePath,
    outputVariable: args.outputVariable ?? OUTPUT_KEYS[normalized],
  };

  if (normalized === 'open') {
    return { sessionId: key, engine: session.engine, url: page.url(), title: await page.title() };
  }

  const outputs: Record<string, unknown> = {};
  const inline = Boolean(options.inlineArtifacts || options.localOnly);
  const agentOpts: BrowserRunOptions = {
    orgId,
    executionId: null,
    workflowId: null,
    allowedDomains: session.allowedDomains,
    defaultTimeoutMs: session.defaultTimeoutMs,
    inlineArtifacts: inline,
    collectedArtifacts: [],
    collectedExtractions: [],
    currentStepIndex: 0,
  };
  const outcome = await executeStep(page, session.context, step, agentOpts, outputs);
  return {
    sessionId: key,
    engine: session.engine,
    ok: true,
    detail: outcome.detail,
    url: page.url(),
    ...(Object.keys(outputs).length ? { output: outputs } : {}),
    ...(outcome.screenshotArtifactId ? { screenshotArtifactId: outcome.screenshotArtifactId } : {}),
    ...(outcome.downloadArtifactId ? { downloadArtifactId: outcome.downloadArtifactId } : {}),
    ...(inline
      ? {
          artifacts: (agentOpts.collectedArtifacts ?? []).map((artifact) => ({
            kind: artifact.kind,
            name: artifact.name,
            mimeType: artifact.mimeType,
            stepIndex: 0,
            base64: artifact.buffer.toString('base64'),
          })),
          extractions: agentOpts.collectedExtractions ?? [],
        }
      : {}),
  };
}

/** Persists artifacts/extractions returned by a remote worker agent action. */
async function persistAgentWorkerResult(orgId: string, remote: any): Promise<Record<string, unknown>> {
  if (!remote || typeof remote !== 'object') return { ok: false, detail: 'Empty worker response' };
  const artifacts = Array.isArray(remote.artifacts) ? remote.artifacts : [];
  const persisted: Record<string, string> = {};
  for (const artifact of artifacts) {
    const kind = artifact?.kind === 'download' ? 'download' : 'screenshot';
    const buffer = Buffer.from(String(artifact?.base64 ?? ''), 'base64');
    if (!buffer.length) continue;
    const id = await persistArtifactBuffer(
      orgId,
      null,
      null,
      kind,
      String(artifact?.name ?? kind),
      String(artifact?.mimeType ?? (kind === 'screenshot' ? 'image/png' : 'application/octet-stream')),
      buffer,
    );
    if (kind === 'screenshot' && !persisted.screenshotArtifactId) persisted.screenshotArtifactId = id;
    if (kind === 'download' && !persisted.downloadArtifactId) persisted.downloadArtifactId = id;
  }
  for (const extraction of Array.isArray(remote.extractions) ? remote.extractions : []) {
    await persistExtraction(orgId, null, null, extraction?.outputVariable, extraction?.data, String(extraction?.kind ?? 'extraction')).catch(() => {});
  }
  const { artifacts: _a, extractions: _e, ...rest } = remote;
  return { ...rest, ...persisted };
}

/** Scrape one or more URLs (same-origin crawl within limits) in a real browser. */
export async function scrapeUrls(
  orgId: string,
  startUrl: string,
  options: { maxPages?: number; selector?: string } = {},
): Promise<Record<string, unknown>> {
  const runtime = await resolveBrowserRuntime(orgId);
  if (runtime.adapter === 'playwright_worker') {
    try {
      const remote = await workerRequest<any>(
        runtime,
        'v1/scrape',
        'POST',
        { orgId, url: startUrl, options },
        runtime.maxDurationMs + config.browser.workerTimeoutMs + 30_000,
      );
      return remote?.result && typeof remote.result === 'object' ? remote.result : remote;
    } catch (error) {
      throw ApiError.upstream(`Browser worker error: ${(error as Error).message.split('\n')[0]?.slice(0, 400)}`);
    }
  }
  return scrapeUrlsLocal(orgId, startUrl, options, true);
}

/** Real-browser scrape. `persist` is false inside the worker (no database there). */
export async function scrapeUrlsLocal(
  orgId: string,
  startUrl: string,
  options: { maxPages?: number; selector?: string } = {},
  persist = false,
): Promise<Record<string, unknown>> {
  const maxPages = Math.min(Math.max(options.maxPages ?? 1, 1), 20);
  const base = baseBrowserRuntime();
  const localRuntime: BrowserRuntimeSettings = {
    ...base,
    adapter: base.adapter === 'playwright_cdp' ? 'playwright_cdp' : 'playwright_local',
    workerUrl: null,
    workerToken: null,
  };
  const engine = await pickEngine(localRuntime);
  const { browser } = await launchEngine(engine, localRuntime);
  const pages: Array<Record<string, unknown>> = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    await context.route('**/*', async (route) => {
      const request = route.request();
      if (request.resourceType() === 'document') {
        try {
          await assertBrowserUrl(request.url(), orgId);
        } catch {
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
    const page = await context.newPage();
    const start = await assertBrowserUrl(startUrl, orgId);
    const origin = start.origin;
    const queue = [start.toString()];
    const visited = new Set<string>();
    while (queue.length && pages.length < maxPages) {
      const target = queue.shift()!;
      if (visited.has(target)) continue;
      visited.add(target);
      const url = await assertBrowserUrl(target, orgId);
      await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: config.browser.defaultTimeoutMs });
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      const extracted = await extractPageStructured(page, options.selector);
      pages.push({ url: page.url(), ...extracted });
      if (maxPages > 1) {
        for (const link of extracted.links as Array<{ href: string }>) {
          try {
            const next = new URL(link.href, page.url());
            if (next.origin === origin && !visited.has(next.toString())) queue.push(next.toString());
          } catch {
            /* ignore malformed href */
          }
        }
      }
    }
    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }
  if (persist) {
    await storeExtraction({ orgId, workflowId: null, executionId: null, inlineArtifacts: false }, 'scrape', pages, 'scrape').catch(() => {});
  }
  return { pages, pageCount: pages.length, engine };
}

/* -------------------------------------------------------------------------- */
/* Saved browser sessions (encrypted storage state, tenant scoped)            */
/* -------------------------------------------------------------------------- */

async function loadStorageState(orgId: string, sessionRowId: string): Promise<unknown> {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_sessions WHERE id = $1 AND org_id = $2', [sessionRowId, orgId]);
    const row = rows[0];
    if (!row) throw ApiError.notFound('Browser session not found');
    if (row.status === 'revoked') {
      throw ApiError.badRequest('Browser account is disconnected; reconnect it before use');
    }
    if (!row.storage_state_enc) return undefined;
    return decryptJson(row.storage_state_enc);
  });
}

async function saveStorageState(orgId: string, sessionRowId: string, state: unknown): Promise<void> {
  await withTenant({ orgId }, async (q) => {
    await q.query(
      `UPDATE browser_sessions SET storage_state_enc = $2, last_verified_at = now(), updated_at = now()
       WHERE id = $1 AND org_id = $3`,
      [sessionRowId, encryptJson(state), orgId],
    );
  }).catch((error) => logger.warn('failed to persist browser session state', { error: (error as Error).message }));
}

export async function listBrowserSessions(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT s.id, s.name, s.account_label, s.website_id, s.origin, s.login_url, s.status, s.last_verified_at, s.expires_at,
              s.last_error, s.login_started_at, s.created_at, s.updated_at,
              (s.storage_state_enc IS NOT NULL) AS has_saved_state, w.name AS website_name
       FROM browser_sessions s LEFT JOIN browser_websites w ON w.id = s.website_id AND w.org_id = s.org_id
       WHERE s.org_id = $1 ORDER BY w.name NULLS LAST, s.created_at DESC`,
      [orgId],
    );
    return rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      accountLabel: row.account_label ?? null,
      websiteId: row.website_id ?? null,
      websiteName: row.website_name ?? null,
      origin: row.origin,
      loginUrl: row.login_url ?? null,
      status: row.status,
      lastVerifiedAt: row.last_verified_at,
      expiresAt: row.expires_at,
      lastError: row.last_error ?? null,
      loginStartedAt: row.login_started_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      hasSavedState: Boolean(row.has_saved_state),
    }));
  });
}

export interface BrowserAccountInput {
  name: string;
  origin?: string;
  websiteId?: string | null;
  accountLabel?: string | null;
  loginUrl?: string | null;
  storageState?: unknown;
}

export async function createBrowserSession(orgId: string, userId: string, input: BrowserAccountInput) {
  let originRaw = (input.origin ?? '').trim();
  if (!originRaw && input.websiteId) {
    const website = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query<any>('SELECT url FROM browser_websites WHERE id = $1 AND org_id = $2', [input.websiteId, orgId]);
      return rows[0] ?? null;
    });
    if (!website) throw ApiError.notFound('Website not found');
    originRaw = String(website.url);
  }
  if (!originRaw) throw ApiError.badRequest('A browser account needs an origin URL or a registered website');
  const originUrl = await assertBrowserUrl(originRaw, orgId);
  let loginUrl: string | null = null;
  if (input.loginUrl?.trim()) {
    const parsedLogin = await assertBrowserUrl(input.loginUrl.trim(), orgId);
    loginUrl = parsedLogin.toString();
  }
  if (input.websiteId) {
    const exists = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query('SELECT 1 FROM browser_websites WHERE id = $1 AND org_id = $2', [input.websiteId, orgId]);
      return rows.length > 0;
    });
    if (!exists) throw ApiError.notFound('Website not found');
  }
  const runtime = await resolveBrowserRuntime(orgId);
  const expiresAt = new Date(Date.now() + runtime.sessionTtlMinutes * 60_000).toISOString();
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO browser_sessions (org_id, user_id, name, account_label, website_id, origin, login_url, storage_state_enc, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) RETURNING id`,
      [
        orgId,
        userId,
        input.name.trim(),
        input.accountLabel?.trim() || null,
        input.websiteId ?? null,
        originUrl.origin,
        loginUrl,
        input.storageState ? encryptJson(input.storageState) : null,
        expiresAt,
      ],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'browser.session_created',
      resourceType: 'browser_session',
      resourceId: rows[0]!.id,
      metadata: { origin: originUrl.origin, websiteId: input.websiteId ?? null },
    });
    return { id: rows[0]!.id };
  });
}

export async function updateBrowserSession(
  orgId: string,
  userId: string,
  sessionId: string,
  input: { name?: string; accountLabel?: string | null; websiteId?: string | null; loginUrl?: string | null },
) {
  let loginUrl: string | null | undefined;
  if (input.loginUrl !== undefined) {
    loginUrl = input.loginUrl?.trim() ? (await assertBrowserUrl(input.loginUrl.trim(), orgId)).toString() : null;
  }
  if (input.websiteId) {
    const exists = await withTenant({ orgId }, async (q) => {
      const { rows } = await q.query('SELECT 1 FROM browser_websites WHERE id = $1 AND org_id = $2', [input.websiteId, orgId]);
      return rows.length > 0;
    });
    if (!exists) throw ApiError.notFound('Website not found');
  }
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE browser_sessions SET
         name = COALESCE($2, name),
         account_label = CASE WHEN $3::text IS NULL THEN account_label ELSE $3 END,
         website_id = CASE WHEN $4::uuid IS NULL THEN website_id ELSE $4 END,
         login_url = CASE WHEN $5::text IS NULL THEN login_url ELSE $5 END,
         updated_at = now()
       WHERE id = $1 AND org_id = $6`,
      [sessionId, input.name?.trim() || null, input.accountLabel === undefined ? null : input.accountLabel?.trim() || '', input.websiteId ?? null, loginUrl ?? null, orgId],
    );
    if (!rowCount) throw ApiError.notFound('Browser session not found');
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.session_updated', resourceType: 'browser_session', resourceId: sessionId });
    return { ok: true };
  });
}

export async function deleteBrowserSession(orgId: string, userId: string, sessionId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM browser_sessions WHERE id = $1 AND org_id = $2', [sessionId, orgId]);
    if (!rowCount) throw ApiError.notFound('Browser session not found');
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: 'browser.session_deleted',
      resourceType: 'browser_session',
      resourceId: sessionId,
    });
  });
}

/** Disconnects an account: revokes the saved state and clears encrypted cookies. */
export async function disconnectBrowserSession(orgId: string, userId: string, sessionId: string) {
  const liveKey = loginSessionKey(orgId, sessionId);
  if (interactiveLogins.has(liveKey)) await cancelLoginSession(orgId, userId, sessionId).catch(() => {});
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query(
      `UPDATE browser_sessions SET status = 'revoked', storage_state_enc = NULL, updated_at = now() WHERE id = $1 AND org_id = $2`,
      [sessionId, orgId],
    );
    if (!rowCount) throw ApiError.notFound('Browser session not found');
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.session_disconnected', resourceType: 'browser_session', resourceId: sessionId });
    return { ok: true, status: 'revoked' };
  });
}

/** Verify a saved account by opening its origin in a real browser with its saved state. */
export async function verifyBrowserSession(orgId: string, userId: string, sessionId: string, options: { renewExpiry?: boolean } = {}) {
  const session = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_sessions WHERE id = $1 AND org_id = $2', [sessionId, orgId]);
    return rows[0] ?? null;
  });
  if (!session) throw ApiError.notFound('Browser session not found');
  if (session.status === 'revoked') throw ApiError.badRequest('This browser account is disconnected. Reconnect it first.');
  const runtime = await resolveBrowserRuntime(orgId);
  const result = await runBrowserSteps([{ action: 'open_url', url: session.login_url || session.origin }], {
    orgId,
    sessionRowId: sessionId,
    saveSessionRowId: session.storage_state_enc ? sessionId : null,
    maxDurationMs: Math.min(runtime.maxDurationMs, 120_000),
  });
  const verified = result.status === 'success';
  const newExpiry = new Date(Date.now() + runtime.sessionTtlMinutes * 60_000).toISOString();
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE browser_sessions SET status = $2,
         last_verified_at = CASE WHEN $3 THEN now() ELSE last_verified_at END,
         expires_at = CASE WHEN $3 AND $5 THEN $6::timestamptz ELSE expires_at END,
         last_error = $4, updated_at = now()
       WHERE id = $1 AND org_id = $7`,
      [sessionId, verified ? 'active' : 'expired', verified, verified ? null : result.error ?? 'Verification failed', Boolean(options.renewExpiry), newExpiry, orgId],
    );
    await recordAudit(q, {
      orgId,
      actorUserId: userId,
      action: verified ? 'browser.session_verified' : 'browser.session_verify_failed',
      resourceType: 'browser_session',
      resourceId: sessionId,
      metadata: { engine: result.engine },
    });
  });
  return { verified, engine: result.engine, error: result.error ?? null, status: verified ? 'active' : 'expired' };
}

/** Reconnect an expired or disconnected account: import new state if given, then verify for real. */
export async function reconnectBrowserSession(
  orgId: string,
  userId: string,
  sessionId: string,
  input: { storageState?: unknown } = {},
) {
  const session = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_sessions WHERE id = $1 AND org_id = $2', [sessionId, orgId]);
    return rows[0] ?? null;
  });
  if (!session) throw ApiError.notFound('Browser session not found');
  if (input.storageState !== undefined) {
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(
        `UPDATE browser_sessions SET storage_state_enc = $2, status = 'pending', last_error = NULL, updated_at = now() WHERE id = $1 AND org_id = $3`,
        [sessionId, encryptJson(input.storageState), orgId],
      );
    });
    return verifyBrowserSession(orgId, userId, sessionId, { renewExpiry: true });
  }
  const hasState = Boolean(session.storage_state_enc);
  const verified = await verifyBrowserSession(orgId, userId, sessionId, { renewExpiry: true });
  if (verified.verified) return verified;
  if (!hasState && session.status === 'revoked') {
    throw ApiError.badRequest('This account is disconnected and has no saved session. Start a login session or import a saved state.');
  }
  return verified;
}

/* -------------------------------------------------------------------------- */
/* Interactive login sessions (manual sign-in + MFA on a host with a display) */
/* -------------------------------------------------------------------------- */

interface InteractiveLogin {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  startedAt: number;
}

const interactiveLogins = new Map<string, InteractiveLogin>();
const LOGIN_TTL_MS = 15 * 60_000;

function loginSessionKey(orgId: string, sessionId: string): string {
  return `${orgId}:${sessionId}`;
}

async function closeInteractiveLogin(key: string): Promise<void> {
  const entry = interactiveLogins.get(key);
  if (!entry) return;
  interactiveLogins.delete(key);
  await entry.context.close().catch(() => {});
  await entry.browser.close().catch(() => {});
}

/**
 * Opens a headed browser on the server host so a person can sign in manually,
 * including legitimate MFA challenges. Lumo never sees or stores a password:
 * only the resulting Playwright storage state is encrypted afterwards.
 */
export async function startLoginSession(orgId: string, userId: string, sessionId: string) {
  const session = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_sessions WHERE id = $1 AND org_id = $2', [sessionId, orgId]);
    return rows[0] ?? null;
  });
  if (!session) throw ApiError.notFound('Browser session not found');
  const runtime = await resolveBrowserRuntime(orgId);
  if (runtime.adapter === 'playwright_worker') {
    throw ApiError.badRequest(
      'Interactive login opens a browser window on the server host. This workspace uses a remote browser worker: run the import-state flow or deploy the worker on a host with a display (Xvfb) and use its login endpoint.',
    );
  }
  const key = loginSessionKey(orgId, sessionId);
  await closeInteractiveLogin(key);
  const target = String(session.login_url || session.origin);
  const url = await assertBrowserUrl(target, orgId);
  const engine = await pickEngine({ ...runtime, headless: false });
  let browser: Browser | null = null;
  try {
    const launched = await launchEngine(engine, { ...runtime, headless: false });
    browser = launched.browser;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: runtime.maxDurationMs > 30_000 ? 30_000 : runtime.maxDurationMs });
    interactiveLogins.set(key, { browser, context, page, startedAt: Date.now() });
    await withTenant({ orgId, userId }, async (q) => {
      await q.query(`UPDATE browser_sessions SET login_started_at = now(), updated_at = now() WHERE id = $1 AND org_id = $2`, [sessionId, orgId]);
      await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.login_started', resourceType: 'browser_session', resourceId: sessionId });
    });
    return {
      started: true,
      engine,
      url: page.url(),
      expiresInMinutes: Math.round(LOGIN_TTL_MS / 60_000),
      message: 'A browser window opened on the Lumo host. Sign in there, complete any MFA challenge, then call login/complete to save the authorized session.',
    };
  } catch (error) {
    await browser?.close().catch(() => {});
    throw ApiError.upstream(
      `Could not open an interactive browser on this host: ${(error as Error).message.split('\n')[0]}. A display (for example Xvfb) is required for manual sign-in; otherwise import a saved storage state.`,
    );
  }
}

/** Saves the storage state from the manual login window (encrypted) and verifies it. */
export async function completeLoginSession(orgId: string, userId: string, sessionId: string) {
  const key = loginSessionKey(orgId, sessionId);
  const entry = interactiveLogins.get(key);
  if (!entry) throw ApiError.badRequest('No interactive login session is open for this account. Start one first.');
  if (Date.now() - entry.startedAt > LOGIN_TTL_MS) {
    await closeInteractiveLogin(key);
    throw ApiError.badRequest('The interactive login session expired. Start a new one.');
  }
  const state = await entry.context.storageState();
  await closeInteractiveLogin(key);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE browser_sessions SET storage_state_enc = $2, status = 'pending', last_error = NULL, updated_at = now() WHERE id = $1 AND org_id = $3`,
      [sessionId, encryptJson(state), orgId],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.login_completed', resourceType: 'browser_session', resourceId: sessionId });
  });
  const verified = await verifyBrowserSession(orgId, userId, sessionId, { renewExpiry: true });
  return { saved: true, ...verified };
}

export async function cancelLoginSession(orgId: string, userId: string, sessionId: string) {
  const key = loginSessionKey(orgId, sessionId);
  await closeInteractiveLogin(key);
  await withTenant({ orgId, userId }, async (q) => {
    await q.query(`UPDATE browser_sessions SET login_started_at = NULL, updated_at = now() WHERE id = $1 AND org_id = $2`, [sessionId, orgId]);
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.login_cancelled', resourceType: 'browser_session', resourceId: sessionId });
  });
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* Artifacts                                                                  */
/* -------------------------------------------------------------------------- */

export async function listArtifacts(orgId: string, executionId?: string, kind?: string) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'org_id = $1';
    if (executionId) {
      params.push(executionId);
      where += ` AND execution_id = $${params.length}`;
    }
    if (kind) {
      params.push(kind);
      where += ` AND kind = $${params.length}`;
    }
    const { rows } = await q.query<any>(
      `SELECT id, workflow_id, execution_id, kind, name, mime_type, size_bytes, (data IS NOT NULL) AS has_data, created_at
       FROM browser_artifacts WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
      params,
    );
    return rows.map((row: any) => ({
      id: row.id,
      workflowId: row.workflow_id,
      executionId: row.execution_id,
      kind: row.kind,
      name: row.name,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes ?? 0),
      hasData: Boolean(row.has_data),
      createdAt: row.created_at,
    }));
  });
}

export async function getArtifact(orgId: string, artifactId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_artifacts WHERE id = $1 AND org_id = $2', [artifactId, orgId]);
    const row = rows[0];
    if (!row) throw ApiError.notFound('Artifact not found');
    return row;
  });
}

export async function readArtifact(orgId: string, artifactId: string): Promise<{ buffer: Buffer; mimeType: string; name: string }> {
  const row = await getArtifact(orgId, artifactId);
  if (row.data) {
    return {
      buffer: Buffer.from(JSON.stringify(row.data)),
      mimeType: 'application/json',
      name: `${row.name}.json`,
    };
  }
  if (!row.file_path) throw ApiError.notFound('Artifact file is missing');
  const base = path.resolve(config.uploadDir, 'browser', orgId);
  const resolved = path.resolve(row.file_path);
  if (!resolved.startsWith(base)) throw ApiError.forbidden('Artifact path is outside the workspace area.', 'browser_path_outside_workspace');
  const buffer = await fs.readFile(resolved);
  return { buffer, mimeType: row.mime_type ?? 'application/octet-stream', name: row.name };
}

export async function listExtractedData(orgId: string, executionId?: string) {
  return withTenant({ orgId }, async (q) => {
    const params: unknown[] = [orgId];
    let where = 'org_id = $1';
    if (executionId) {
      params.push(executionId);
      where += ` AND execution_id = $${params.length}`;
    }
    const { rows } = await q.query<any>(
      `SELECT id, workflow_id, execution_id, output_variable, kind, data, created_at
       FROM browser_extracted_data WHERE ${where} ORDER BY created_at DESC LIMIT 100`,
      params,
    );
    return rows;
  });
}

/* -------------------------------------------------------------------------- */
/* Registered websites (domain allowlists, timeouts, instructions)            */
/* -------------------------------------------------------------------------- */

const WEBSITE_CATEGORIES = ['general', 'business', 'dashboard', 'portal', 'ecommerce', 'booking', 'crm', 'other'];

export interface WebsiteInput {
  name?: string;
  url?: string;
  category?: string;
  loginRequired?: boolean;
  defaultTimeoutMs?: number;
  allowedDomains?: string[] | string;
  instructions?: string | null;
  defaultAccountId?: string | null;
}

function mapWebsite(row: any) {
  const accounts = Number(row.account_count ?? 0);
  const active = Number(row.active_accounts ?? 0);
  const sessionStatus = active > 0 ? 'connected' : accounts > 0 ? 'pending_login' : 'no_account';
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    category: row.category,
    loginRequired: Boolean(row.login_required),
    defaultTimeoutMs: Number(row.default_timeout_ms ?? 30000),
    allowedDomains: Array.isArray(row.allowed_domains) ? row.allowed_domains : [],
    instructions: row.instructions ?? null,
    defaultAccountId: row.default_account_id ?? null,
    accountCount: accounts,
    activeAccountCount: active,
    sessionStatus,
    lastConnectedAt: row.last_connected_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listWebsites(orgId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT w.*,
              (SELECT COUNT(*)::int FROM browser_sessions s WHERE s.org_id = w.org_id AND s.website_id = w.id) AS account_count,
              (SELECT COUNT(*)::int FROM browser_sessions s WHERE s.org_id = w.org_id AND s.website_id = w.id AND s.status = 'active') AS active_accounts,
              (SELECT MAX(s.last_verified_at) FROM browser_sessions s WHERE s.org_id = w.org_id AND s.website_id = w.id) AS last_connected_at
       FROM browser_websites w WHERE w.org_id = $1 ORDER BY w.created_at DESC`,
      [orgId],
    );
    return rows.map(mapWebsite);
  });
}

export async function getWebsite(orgId: string, websiteId: string) {
  return withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>(
      `SELECT w.*,
              (SELECT COUNT(*)::int FROM browser_sessions s WHERE s.org_id = w.org_id AND s.website_id = w.id) AS account_count,
              (SELECT COUNT(*)::int FROM browser_sessions s WHERE s.org_id = w.org_id AND s.website_id = w.id AND s.status = 'active') AS active_accounts,
              (SELECT MAX(s.last_verified_at) FROM browser_sessions s WHERE s.org_id = w.org_id AND s.website_id = w.id) AS last_connected_at
       FROM browser_websites w WHERE w.id = $1 AND w.org_id = $2`,
      [websiteId, orgId],
    );
    if (!rows[0]) throw ApiError.notFound('Website not found');
    return mapWebsite(rows[0]);
  });
}

async function assertOrgAccount(orgId: string, accountId: string): Promise<void> {
  const exists = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query('SELECT 1 FROM browser_sessions WHERE id = $1 AND org_id = $2', [accountId, orgId]);
    return rows.length > 0;
  });
  if (!exists) throw ApiError.notFound('Browser account not found');
}

export async function createWebsite(orgId: string, userId: string, input: WebsiteInput) {
  if (!input.name?.trim()) throw ApiError.badRequest('Website name is required');
  if (!input.url?.trim()) throw ApiError.badRequest('Website URL is required');
  const url = await assertBrowserUrl(input.url.trim(), orgId);
  const category = String(input.category ?? 'general').toLowerCase();
  if (!WEBSITE_CATEGORIES.includes(category)) throw ApiError.badRequest(`Unknown website category: ${category}`);
  const timeout = clampInt(input.defaultTimeoutMs ?? 30000, 1000, 120_000, 30000);
  const domains = normalizeAllowedDomains(input.allowedDomains ?? []);
  if (!domains.length) domains.push(url.hostname.toLowerCase());
  if (input.defaultAccountId) await assertOrgAccount(orgId, input.defaultAccountId);
  return withTenant({ orgId, userId }, async (q) => {
    const { rows } = await q.query<{ id: string }>(
      `INSERT INTO browser_websites (org_id, name, url, category, login_required, default_timeout_ms, allowed_domains, instructions, default_account_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        orgId,
        input.name!.trim().slice(0, 160),
        url.toString(),
        category,
        Boolean(input.loginRequired),
        timeout,
        domains,
        input.instructions?.trim().slice(0, 4000) || null,
        input.defaultAccountId ?? null,
        userId,
      ],
    );
    const websiteId = rows[0]!.id;
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.website_created', resourceType: 'browser_website', resourceId: websiteId, metadata: { url: url.origin } });
    return { id: websiteId };
  });
}

export async function updateWebsite(orgId: string, userId: string, websiteId: string, input: WebsiteInput) {
  const existing = await withTenant({ orgId }, async (q) => {
    const { rows } = await q.query<any>('SELECT * FROM browser_websites WHERE id = $1 AND org_id = $2', [websiteId, orgId]);
    return rows[0] ?? null;
  });
  if (!existing) throw ApiError.notFound('Website not found');
  let urlString: string | null = null;
  let domains: string[] | null = null;
  if (input.url?.trim()) {
    const parsed = await assertBrowserUrl(input.url.trim(), orgId);
    urlString = parsed.toString();
    domains = normalizeAllowedDomains(input.allowedDomains ?? []);
    if (!domains.length) domains = [parsed.hostname.toLowerCase()];
  } else if (input.allowedDomains !== undefined) {
    domains = normalizeAllowedDomains(input.allowedDomains);
  }
  if (input.category !== undefined && !WEBSITE_CATEGORIES.includes(String(input.category).toLowerCase())) {
    throw ApiError.badRequest(`Unknown website category: ${input.category}`);
  }
  if (input.defaultAccountId) await assertOrgAccount(orgId, input.defaultAccountId);
  return withTenant({ orgId, userId }, async (q) => {
    await q.query(
      `UPDATE browser_websites SET
         name = COALESCE($2, name),
         url = COALESCE($3, url),
         category = COALESCE($4, category),
         login_required = COALESCE($5, login_required),
         default_timeout_ms = COALESCE($6, default_timeout_ms),
         allowed_domains = COALESCE($7, allowed_domains),
         instructions = CASE WHEN $8::text IS NULL THEN instructions ELSE $8 END,
         default_account_id = CASE WHEN $9::uuid IS NULL THEN default_account_id ELSE $9 END,
         updated_at = now()
       WHERE id = $1 AND org_id = $10`,
      [
        websiteId,
        input.name?.trim().slice(0, 160) || null,
        urlString,
        input.category ? String(input.category).toLowerCase() : null,
        input.loginRequired === undefined ? null : Boolean(input.loginRequired),
        input.defaultTimeoutMs === undefined ? null : clampInt(input.defaultTimeoutMs, 1000, 120_000, 30000),
        domains,
        input.instructions === undefined ? null : input.instructions?.trim().slice(0, 4000) || '',
        input.defaultAccountId ?? null,
        orgId,
      ],
    );
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.website_updated', resourceType: 'browser_website', resourceId: websiteId });
    return { ok: true };
  });
}

export async function deleteWebsite(orgId: string, userId: string, websiteId: string) {
  return withTenant({ orgId, userId }, async (q) => {
    const { rowCount } = await q.query('DELETE FROM browser_websites WHERE id = $1 AND org_id = $2', [websiteId, orgId]);
    if (!rowCount) throw ApiError.notFound('Website not found');
    await recordAudit(q, { orgId, actorUserId: userId, action: 'browser.website_deleted', resourceType: 'browser_website', resourceId: websiteId });
    return { ok: true };
  });
}

/* -------------------------------------------------------------------------- */
/* Automation overview (real database metrics + recent activity)              */
/* -------------------------------------------------------------------------- */

export async function getAutomationOverview(orgId: string) {
  const limits = await loadOrgLimits(orgId);
  return withTenant({ orgId }, async (q) => {
    const wf = await q.query<any>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE is_enabled)::int AS active,
              COUNT(*) FILTER (WHERE trigger_type = 'schedule')::int AS scheduled,
              COUNT(*) FILTER (WHERE trigger_type = 'schedule' AND is_enabled)::int AS scheduled_enabled
       FROM workflows WHERE org_id = $1`,
      [orgId],
    );
    const ex = await q.query<any>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'success')::int AS completed,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              COUNT(*) FILTER (WHERE status = 'running')::int AS running,
              COUNT(*) FILTER (WHERE status = 'waiting_for_approval')::int AS waiting_approval
       FROM workflow_executions WHERE org_id = $1`,
      [orgId],
    );
    const approvals = await q.query<any>(
      `SELECT COUNT(*)::int AS n FROM browser_approvals
       WHERE org_id = $1 AND status = 'pending' AND (expires_at IS NULL OR expires_at > now())`,
      [orgId],
    );
    const usage = await q.query<any>(
      `SELECT
         (SELECT COUNT(*)::int FROM workflow_executions WHERE org_id = $1 AND started_at >= date_trunc('day', now())) AS runs_today,
         (SELECT COUNT(*)::int FROM workflow_executions WHERE org_id = $1 AND started_at >= date_trunc('month', now())) AS runs_month,
         (SELECT COUNT(*)::int FROM workflow_executions WHERE org_id = $1 AND status = 'success' AND started_at >= date_trunc('month', now())) AS completed_month,
         (SELECT COALESCE(SUM(size_bytes), 0)::bigint FROM browser_artifacts WHERE org_id = $1) AS artifact_bytes,
         (SELECT COUNT(*)::int FROM browser_artifacts WHERE org_id = $1) AS artifact_count`,
      [orgId],
    );
    const recent = await q.query<any>(
      `SELECT e.id, e.workflow_id, w.name AS workflow_name, e.status, e.trigger, e.started_at, e.finished_at, e.error
       FROM workflow_executions e JOIN workflows w ON w.id = e.workflow_id
       WHERE e.org_id = $1 ORDER BY e.started_at DESC LIMIT 10`,
      [orgId],
    );
    const wfRow = wf.rows[0] ?? {};
    const exRow = ex.rows[0] ?? {};
    const usageRow = usage.rows[0] ?? {};
    return {
      totalAutomations: Number(wfRow.total ?? 0),
      activeAutomations: Number(wfRow.active ?? 0),
      scheduledAutomations: Number(wfRow.scheduled ?? 0),
      scheduledEnabled: Number(wfRow.scheduled_enabled ?? 0),
      totalExecutions: Number(exRow.total ?? 0),
      completedExecutions: Number(exRow.completed ?? 0),
      failedExecutions: Number(exRow.failed ?? 0),
      runningExecutions: Number(exRow.running ?? 0),
      waitingForApprovalExecutions: Number(exRow.waiting_approval ?? 0),
      pendingApprovals: Number(approvals.rows[0]?.n ?? 0),
      usage: {
        runsToday: Number(usageRow.runs_today ?? 0),
        dailyLimit: limits.dailyRunLimit,
        runsThisMonth: Number(usageRow.runs_month ?? 0),
        completedThisMonth: Number(usageRow.completed_month ?? 0),
        artifactCount: Number(usageRow.artifact_count ?? 0),
        artifactBytes: Number(usageRow.artifact_bytes ?? 0),
      },
      limits,
      recentActivity: recent.rows.map((row: any) => ({
        id: row.id,
        workflowId: row.workflow_id,
        workflowName: row.workflow_name,
        status: row.status,
        trigger: row.trigger,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        error: row.error,
      })),
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Cleanup and platform monitoring                                            */
/* -------------------------------------------------------------------------- */

/** Deletes old artifacts and marks expired accounts. Safe to run repeatedly. */
export async function cleanupBrowserData(): Promise<{
  removedArtifacts: number;
  removedExtracted: number;
  expiredSessions: number;
  purgedLive: number;
}> {
  const purgedLive = await purgeExpiredLiveSessions().catch(() => 0);
  const orgs = await dbQuery<{ org_id: string }>('SELECT DISTINCT org_id FROM browser_artifacts');
  let removedArtifacts = 0;
  let removedExtracted = 0;
  for (const row of orgs.rows) {
    const runtime = await resolveBrowserRuntime(row.org_id).catch(() => null);
    const days = runtime?.screenshotRetentionDays ?? 30;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const old = await dbQuery<any>('SELECT id, file_path FROM browser_artifacts WHERE org_id = $1 AND created_at < $2', [row.org_id, cutoff]);
    const base = path.resolve(config.uploadDir, 'browser', row.org_id);
    for (const artifact of old.rows) {
      if (artifact.file_path) {
        const resolved = path.resolve(artifact.file_path);
        if (resolved.startsWith(base)) await fs.unlink(resolved).catch(() => {});
      }
      await dbQuery('DELETE FROM browser_artifacts WHERE id = $1', [artifact.id]);
      removedArtifacts += 1;
    }
    const extracted = await dbQuery(`DELETE FROM browser_extracted_data WHERE org_id = $1 AND created_at < $2`, [row.org_id, cutoff]);
    removedExtracted += extracted.rowCount;
  }
  const expired = await dbQuery(
    `UPDATE browser_sessions SET status = 'expired', updated_at = now()
     WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < now()`,
  );
  // Close expired interactive login windows.
  for (const [key, entry] of Array.from(interactiveLogins.entries())) {
    if (Date.now() - entry.startedAt > LOGIN_TTL_MS) await closeInteractiveLogin(key).catch(() => {});
  }
  return { removedArtifacts, removedExtracted, expiredSessions: expired.rowCount, purgedLive };
}

/** Platform-admin view of browser infrastructure: worker health, capacity, queue. */
export async function platformBrowserStatus() {
  const runtime = await resolveBrowserRuntime(null);
  let worker: Record<string, unknown>;
  let localHealth: unknown = null;
  if (runtime.workerUrl) {
    let health: any = null;
    let error: string | null = null;
    try {
      health = await workerRequest(runtime, 'v1/health', 'GET', undefined, 8000);
    } catch (probeError) {
      error = (probeError as Error).message.split('\n')[0]?.slice(0, 300) ?? 'Worker health check failed';
    }
    worker = {
      configured: true,
      connected: Boolean(health),
      error,
      engines: Array.isArray(health?.engines) ? health.engines : [],
      activeEngine: health?.activeEngine ?? null,
      activeVersion: health?.activeVersion ?? null,
      activeRuns: typeof health?.activeRuns === 'number' ? health.activeRuns : null,
      maxConcurrency: typeof health?.maxConcurrency === 'number' ? health.maxConcurrency : runtime.maxConcurrency,
      uptimeSeconds: typeof health?.uptimeSeconds === 'number' ? health.uptimeSeconds : null,
    };
  } else {
    worker = { configured: false, connected: null, error: null, engines: [], activeEngine: null, activeVersion: null, activeRuns: null, maxConcurrency: null, uptimeSeconds: null };
    localHealth = await browserHealth(false, null).catch((error) => ({ status: 'unavailable', error: (error as Error).message.split('\n')[0] }));
  }
  const { jobStats } = await import('./jobs.js');
  const jobs = await jobStats().catch(() => ({ counts: [], recent: [] }));
  return {
    checkedAt: new Date().toISOString(),
    adapter: runtime.workerUrl ? 'playwright_worker' : runtime.adapter,
    runtime: {
      engines: runtime.enginePreference,
      maxConcurrency: runtime.maxConcurrency,
      maxDurationMs: runtime.maxDurationMs,
      orgDailyRunLimit: config.browser.orgDailyRunLimit,
      orgMaxConcurrency: config.browser.orgMaxConcurrency,
      artifactRetentionDays: config.browser.artifactRetentionDays,
      workerUrlConfigured: Boolean(runtime.workerUrl),
      workerTokenConfigured: Boolean(runtime.workerToken),
    },
    worker,
    localHealth,
    activeRuns: activeBrowserRuns(),
    activeRunsByOrg: activeBrowserRunsByOrg(),
    jobCounts: jobs.counts,
    recentJobs: jobs.recent.slice(0, 10),
  };
}
