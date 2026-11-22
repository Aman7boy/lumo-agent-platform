import http from 'node:http';
import { config } from './config.js';
import { createApp } from './app.js';
import { closeDb, initDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { startWorker, stopWorker } from './services/jobs.js';
import { logger } from './lib/logger.js';
import { BRAND } from '../shared/brand.js';

async function main() {
  logger.info(`starting ${BRAND.name.toLowerCase()} api`, { env: config.env, port: config.port });
  await initDb();
  await runMigrations();
  startWorker();

  const app = createApp();
  const server = http.createServer(app);

  server.listen(config.port, config.host, () => {
    logger.info(`api listening on http://${config.host}:${config.port}`);
  });

  const shutdown = async (signal: string) => {
    logger.info(`received ${signal}, shutting down`);
    stopWorker();
    server.close();
    await closeDb().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  logger.error('failed to start api', { error: (error as Error).message, stack: (error as Error).stack });
  process.exit(1);
});
