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
  const envKey = process.env.MASTER_KEY;
  const envSession = process.env.SESSION_SECRET;
  if (envKey && envSession) {
    return { masterKey: Buffer.from(envKey, 'base64'), sessionSecret: envSession };
  }
  if (isProduction) {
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
  devBootstrap: envBool('DEV_BOOTSTRAP', !isProduction),
  /** Allows provider/integration URLs on private networks (self-hosted Ollama,
   *  local gateways). Off by default because user supplied URLs must not reach
   *  internal services. */
  allowPrivateNetwork: envBool('SSRF_ALLOW_PRIVATE', false),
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
