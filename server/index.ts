import dns from 'node:dns';
import http from 'node:http';
import { config } from './config.js';
import { createApp } from './app.js';
import { closeDb, initDb } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { startWorker, stopWorker } from './services/jobs.js';
import { bootstrapPlatformOwner } from './services/security.js';
import { logger } from './lib/logger.js';
import { assertStartupConfig, validateStartup } from './lib/startup.js';
import { BRAND } from '../shared/brand.js';

/**
 * Last line of defence. A transient socket fault (ECONNRESET/ECONNABORTED from
 * the database or an upstream provider) must never take the API process down,
 * because every crashed process becomes an HTTP 502 for the browser. Errors are
 * logged here and the process keeps serving; only a storm of fatal errors
 * within one minute exits, so a supervisor can restart a truly broken process.
 */
let fatalCount = 0;
let fatalWindowStart = Date.now();

function recordFatal(kind: string, error: unknown) {
  const now = Date.now();
  if (now - fatalWindowStart > 60_000) {
    fatalWindowStart = now;
    fatalCount = 0;
  }
  fatalCount += 1;
  const err = error instanceof Error ? error : new Error(String(error));
  logger.error(kind, { error: err.message, stack: err.stack, fatalCount });
  if (fatalCount > 10) {
    logger.error('too many fatal errors in one minute, exiting for a clean restart');
    process.exit(1);
  }
}

// Prefer IPv4 for outbound provider calls: some shared hosts resolve IPv6
// addresses they cannot route, which surfaces as a bare "fetch failed".
dns.setDefaultResultOrder('ipv4first');

process.on('unhandledRejection', (reason) => recordFatal('unhandled promise rejection', reason));
process.on('uncaughtException', (error) => recordFatal('uncaught exception', error));

async function main() {
  logger.info(`starting ${BRAND.name.toLowerCase()} api`, { env: config.env, port: config.port });
  assertStartupConfig(process.env, config.isProduction);
  if (!config.isProduction) {
    for (const check of validateStartup(process.env, false).checks.filter((c) => c.required && !c.present)) {
      logger.warn('startup config check (non-production, continuing)', { name: check.name, detail: check.detail });
    }
  }
  await initDb();
  await runMigrations();
  const { primeGoogleRuntime } = await import('./services/google-workspace-config.js');
  await primeGoogleRuntime();
  // Load saved Composio settings at boot so database values (base URL, key)
  // are used before the first request instead of the environment fallback.
  const { getComposioSettings } = await import('./lib/composio-settings-store.js');
  await getComposioSettings(true).catch((error) =>
    logger.warn('composio settings load skipped', { error: (error as Error).message }),
  );
  if (config.platformOwnerEmail) {
    // Explicit, operator-controlled bootstrap. Never runs for ordinary signups.
    await bootstrapPlatformOwner(config.platformOwnerEmail).catch((error) =>
      logger.warn('platform owner bootstrap skipped', { error: (error as Error).message }),
    );
  }
  startWorker();

  const app = createApp();
  const server = http.createServer(app);

  // Keep-alive connections through a reverse proxy must outlive the proxy's
  // idle window, otherwise the proxy reuses a socket Node already closed and
  // reports a 502. Generous request timeouts cover long agent/SSE turns.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 300_000;
  server.on('clientError', (error: NodeJS.ErrnoException, socket) => {
    logger.warn('client connection error', { code: error.code, error: error.message });
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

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
