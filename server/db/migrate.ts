import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closeDb, dbExec, dbQuery, initDb, withTransaction } from './index.js';
import { logger } from '../lib/logger.js';

function resolveMigrationsDir(): string {
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations'),
    path.resolve(process.cwd(), 'server', 'db', 'migrations'),
    path.resolve(process.cwd(), 'dist', 'server', 'db', 'migrations'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* ignore */
    }
  }
  return candidates[0];
}

const MIGRATIONS_DIR = resolveMigrationsDir();

export async function runMigrations(): Promise<void> {
  await initDb();
  await dbExec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const applied = new Set(
    (await dbQuery<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
  );
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await withTransaction(async (q) => {
      await q.exec(sql);
      await q.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
    });
    logger.info(`migration applied: ${file}`);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  runMigrations()
    .then(async () => {
      logger.info('database is up to date');
      await closeDb();
      process.exit(0);
    })
    .catch(async (error) => {
      logger.error('migration failed', { error: (error as Error).message });
      await closeDb().catch(() => {});
      process.exit(1);
    });
}
