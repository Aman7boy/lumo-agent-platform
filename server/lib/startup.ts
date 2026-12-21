/**
 * Startup validator. In production the app must not start with a missing or
 * weak required value. A late failure looks like a random 403 or 500 to the
 * user. So the app stops at start and names the missing value.
 *
 * This stack does not use Clerk, Prisma, Redis, or direct provider API keys
 * from the environment. It uses opaque session cookies, raw SQL on Neon via
 * `pg`, optional Redis only for a future queue, and provider keys stored
 * encrypted in the database with an environment fallback. The validator
 * therefore checks the values this code actually reads, and only warns about
 * the optional ones. See SECURITY_403_AUDIT.md.
 */
export interface StartupCheck {
  name: string;
  required: boolean;
  present: boolean;
  detail: string;
}

export function validateStartup(env: NodeJS.ProcessEnv = process.env, isProduction = env.NODE_ENV === 'production'): {
  ok: boolean;
  checks: StartupCheck[];
  missing: string[];
} {
  const get = (name: string) => (env[name] ?? '').trim();
  const has = (name: string) => get(name).length > 0;
  const checks: StartupCheck[] = [];

  const need = (name: string, detail: string) => {
    checks.push({ name, required: isProduction, present: has(name), detail });
  };
  const note = (name: string, detail: string) => {
    checks.push({ name, required: false, present: has(name), detail });
  };

  need('DATABASE_URL', 'Required in production: Neon PostgreSQL connection for all server data.');
  need('SESSION_SECRET', 'Required in production: signs the CSRF value derived from the session token.');
  need('MASTER_KEY', 'Required in production (or ENCRYPTION_KEY): encrypts provider keys and OAuth tokens at rest. Must decode to 32 bytes.');
  need('APP_URL', 'Required in production: public base URL for links and callbacks.');
  need('PLATFORM_OWNER_EMAIL', 'Required in production: the one account that may hold platform ownership.');

  note('ENCRYPTION_KEY', 'Legacy fallback for MASTER_KEY. Use one key only.');
  note('DIRECT_URL', 'Optional here: only needed for Prisma-style migrations. This app runs SQL migrations itself.');
  note('COMPOSIO_API_KEY', 'Optional fallback: the Composio key is normally stored encrypted in the database. Without it, Composio reports failure.');
  note('OPENAI_API_KEY', 'Optional fallback: AI provider keys are normally stored encrypted in the database.');
  note('REDIS_URL', 'Optional: only needed when jobs move to a Redis queue. Jobs now poll the database in this process.');
  note('CLERK_SECRET_KEY', 'Not used: this stack does not use Clerk. See SECURITY_403_AUDIT.md.');

  if (get('MASTER_KEY') && get('ENCRYPTION_KEY') && get('MASTER_KEY') !== get('ENCRYPTION_KEY')) {
    checks.push({
      name: 'MASTER_KEY vs ENCRYPTION_KEY',
      required: isProduction,
      present: false,
      detail: 'MASTER_KEY and ENCRYPTION_KEY differ. The app reads MASTER_KEY first. Two different keys risk decrypt failures. Use one key.',
    });
  }
  if (has('MASTER_KEY')) {
    let bytes = -1;
    try { bytes = Buffer.from(get('MASTER_KEY'), 'base64').length; } catch { bytes = -1; }
    if (bytes !== 32) {
      checks.push({ name: 'MASTER_KEY length', required: isProduction, present: false, detail: `MASTER_KEY must decode to 32 bytes (got ${bytes}). Generate one with: openssl rand -base64 32` });
    }
  }
  if (get('SESSION_SECRET') && get('MASTER_KEY') && get('SESSION_SECRET') === get('MASTER_KEY')) {
    checks.push({ name: 'SESSION_SECRET vs MASTER_KEY', required: isProduction, present: false, detail: 'SESSION_SECRET must differ from MASTER_KEY.' });
  }

  const missing = checks.filter((c) => c.required && !c.present).map((c) => c.name);
  return { ok: missing.length === 0, checks, missing };
}

export function assertStartupConfig(env: NodeJS.ProcessEnv = process.env, isProduction = env.NODE_ENV === 'production'): void {
  const result = validateStartup(env, isProduction);
  if (!result.ok) {
    const lines = result.checks.filter((c) => c.required && !c.present).map((c) => `  - ${c.name}: ${c.detail}`);
    throw new Error(`Missing required production configuration:\n${lines.join('\n')}`);
  }
}
