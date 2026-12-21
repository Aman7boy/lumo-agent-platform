import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const ROOT = process.cwd();

// Node >=20.12 ships process.loadEnvFile; a missing .env is not an error.
try {
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
} catch {
  /* ignore malformed/missing env file */
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

const NODE_ENV = process.env.NODE_ENV ?? 'development';
const isProduction = NODE_ENV === 'production';
const previewOrigin = process.env.PREVIEW_ORIGIN;

function resolveDataDir(): string {
  const dir = path.resolve(ROOT, process.env.DATA_DIR ?? 'data');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const dataDir = resolveDataDir();

/**
 * Determines the cookie SameSite value based on environment.
 * - production: use 'Lax' (default, works with HTTPS)
 * - development/preview: use 'None' with secure flag when previewOrigin is set
 * - otherwise: 'Lax' for local development
 */
function getCookieSameSite(): string {
  if (isProduction) return 'Lax';
  if (previewOrigin) return 'None';
  return 'Lax';
}

function getCookieSecure(): boolean {
  if (isProduction) return true;
  if (previewOrigin) return true;
  return false;
}

/**
 * Secrets. In production they must be provided. In development we persist a
 * generated keypair under data/ so a restart does not invalidate encrypted
 * provider credentials or sessions.
 */
function loadSecrets(): { masterKey: Buffer; sessionSecret: string } {
  const envKey = process.env.MASTER_KEY ?? process.env.ENCRYPTION_KEY;
  const envSession = process.env.SESSION_SECRET;
  if (envKey && envSession) {
    return { masterKey: Buffer.from(envKey, 'base64'), sessionSecret: envSession };
  }
  // The standalone browser worker never stores sessions or credentials; it
  // only executes browser steps, so it may run without the app secrets.
  if (isProduction && process.env.BROWSER_WORKER_STANDALONE !== '1') {
    throw new Error('MASTER_KEY and SESSION_SECRET must be set in production');
  }
  const secretsFile = path.join(dataDir, '.dev-secrets.json');
  if (fs.existsSync(secretsFile)) {
    const parsed = JSON.parse(fs.readFileSync(secretsFile, 'utf8')) as {
      masterKey: string;
      sessionSecret: string;
    };
    return { masterKey: Buffer.from(parsed.masterKey, 'base64'), sessionSecret: parsed.sessionSecret };
  }
  const secrets = {
    masterKey: crypto.randomBytes(32).toString('base64'),
    sessionSecret: crypto.randomBytes(48).toString('base64'),
  };
  fs.writeFileSync(secretsFile, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  return { masterKey: Buffer.from(secrets.masterKey, 'base64'), sessionSecret: secrets.sessionSecret };
}

const secrets = loadSecrets();

export const config = {
  env: NODE_ENV,
  isProduction,
  isTest: NODE_ENV === 'test',
  port: envInt('PORT', 4000),
  host: process.env.HOST ?? '0.0.0.0',
  appUrl: process.env.APP_URL ?? `http://localhost:${envInt('PORT', 4000)}`,
  dataDir,
  uploadDir: path.join(dataDir, 'uploads'),
  databaseUrl: process.env.DATABASE_URL ?? null,
  neonAuthUrl: (process.env.AUTH_URL ?? process.env.NEON_AUTH_BASE_URL ?? '').trim() || null,
  pgliteDir: path.resolve(ROOT, process.env.PGLITE_DIR ?? path.join(dataDir, 'pg')),
  masterKey: secrets.masterKey,
  sessionSecret: secrets.sessionSecret,
  sessionTtlDays: envInt('SESSION_TTL_DAYS', 30),
  maxUploadBytes: envInt('MAX_UPLOAD_MB', 25) * 1024 * 1024,
  rateLimit: {
    windowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000),
    max: envInt('RATE_LIMIT_MAX', 240),
    authMax: envInt('AUTH_RATE_LIMIT_MAX', 20),
  },
  jobs: {
    enabled: envBool('JOBS_ENABLED', true),
    pollMs: envInt('JOBS_POLL_MS', 1500),
  },
  embeddings: {
    // Fallback dimension used to normalise every provider embedding into a
    // single pgvector column.
    dim: envInt('EMBEDDING_DIM', 1536),
  },
  rag: {
    chunkSize: envInt('RAG_CHUNK_SIZE', 1200),
    chunkOverlap: envInt('RAG_CHUNK_OVERLAP', 200),
    topK: envInt('RAG_TOP_K', 6),
  },
  // Development-only convenience endpoint. Always disabled in production,
  // regardless of any environment override, so no public endpoint can claim
  // owner status in a real deployment.
  devBootstrap: !isProduction && envBool('DEV_BOOTSTRAP', true),
  /** The one account that may hold platform ownership. Bootstrap only: the
   *  account must already exist and is promoted explicitly, never on signup. */
  platformOwnerEmail: (process.env.PLATFORM_OWNER_EMAIL ?? '').trim().toLowerCase() || null,
  /** Allows provider/integration URLs on private networks (self-hosted Ollama,
   *  local gateways). Off by default because user supplied URLs must not reach
   *  internal services. */
  allowPrivateNetwork: envBool('SSRF_ALLOW_PRIVATE', false),
  /**
   * Playwright browser engine. The first engine whose binary actually launches
   * a page is used; the one that ran is reported in health and execution
   * output, never assumed. List order is the preference order.
   */
  browser: {
    enabled: envBool('BROWSER_ENABLED', true),
    engines: (process.env.BROWSER_ENGINES ?? 'chromium,firefox,webkit')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => ['chromium', 'firefox', 'webkit'].includes(value)),
    executablePath: (process.env.BROWSER_EXECUTABLE_PATH ?? '').trim() || null,
    headless: envBool('BROWSER_HEADLESS', true),
    maxDurationMs: envInt('BROWSER_MAX_DURATION_MS', 5 * 60_000),
    defaultTimeoutMs: envInt('BROWSER_TIMEOUT_MS', 30_000),
    maxSteps: envInt('BROWSER_MAX_STEPS', 60),
    maxPages: envInt('BROWSER_MAX_PAGES', 10),
    maxDownloadBytes: envInt('BROWSER_MAX_DOWNLOAD_MB', 25) * 1024 * 1024,
    maxConcurrency: Math.max(1, envInt('BROWSER_MAX_CONCURRENCY', 2)),
    sessionTtlMinutes: envInt('BROWSER_SESSION_TTL_MINUTES', 30),
    /** Remote browser worker (separate host). When set, browser work is sent
     *  to the worker over HTTPS with a Bearer token instead of running here. */
    workerUrl: (process.env.BROWSER_WORKER_URL ?? '').trim() || null,
    workerToken: (process.env.BROWSER_WORKER_TOKEN ?? '').trim() || null,
    workerTimeoutMs: envInt('BROWSER_WORKER_TIMEOUT_MS', 30_000),
    /** Per-organization defaults; a browser_org_limits row overrides them. */
    orgDailyRunLimit: envInt('BROWSER_ORG_DAILY_RUN_LIMIT', 500),
    orgMaxConcurrency: Math.max(1, envInt('BROWSER_ORG_MAX_CONCURRENCY', 1)),
    /** Screenshot/download retention; older artifacts are deleted by cleanup. */
    artifactRetentionDays: envInt('BROWSER_ARTIFACT_RETENTION_DAYS', 30),
    approvalTtlHours: Math.max(1, envInt('BROWSER_APPROVAL_TTL_HOURS', 24)),
    /** Test-only: allow loopback test-site URLs. Never set in production. */
    allowTestSite: envBool('BROWSER_ALLOW_TEST_SITE', false),
    launchArgs: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
    ],
  },
  telegram: {
    /** Messages per linked Telegram user per minute before the bot slows down. */
    userRateLimit: Math.max(5, envInt('TELEGRAM_USER_RATE_LIMIT', 60)),
    /** A failed webhook event is retried until it reaches this attempt count. */
    retryMaxAttempts: Math.max(1, envInt('TELEGRAM_RETRY_MAX_ATTEMPTS', 5)),
    /** Lifetime of a Telegram approval button before the execution expires. */
    approvalTtlHours: Math.max(1, envInt('TELEGRAM_APPROVAL_TTL_HOURS', 24)),
  },
  cookieName: 'nexus_session',
  csrfCookieName: 'nexus_csrf',
  dbRole: process.env.DB_APP_ROLE ?? 'nexus_app',
  /** Origin of the Freebuff preview environment, e.g. pv-123.style.dev.
   * When set, cookies are emitted with SameSite=None and Secure so they
   * are sent in cross-origin preview requests. */
  previewOrigin: previewOrigin ?? null,
  getCookieSameSite,
  getCookieSecure,
} as const;

fs.mkdirSync(config.uploadDir, { recursive: true });
