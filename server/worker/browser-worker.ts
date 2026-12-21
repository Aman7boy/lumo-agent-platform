/**
 * Lumo Browser Worker — standalone Playwright execution service.
 *
 * Runs on a separate host from the Lumo web app (Hostinger shared hosting
 * cannot launch Chromium). The central Lumo backend calls this service over
 * HTTP with a Bearer token (BROWSER_WORKER_TOKEN). The worker has no database
 * connection and stores no credentials: storage state passed in a job is used
 * in memory and returned to the backend, which encrypts it.
 *
 * Start:  npx tsx server/worker/browser-worker.ts
 * Or:     node dist/server/worker/browser-worker.js
 *
 * Environment:
 *   BROWSER_WORKER_TOKEN   (required) shared secret; requests without it get 401
 *   BROWSER_WORKER_PORT    default 4100
 *   BROWSER_WORKER_HOST    default 0.0.0.0
 *   BROWSER_ENGINES        default chromium,firefox,webkit
 *   BROWSER_HEADLESS       default 1
 *   BROWSER_MAX_CONCURRENCY default 2
 */
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { logger } from '../lib/logger.js';
import { config } from '../config.js';
import {
  activeBrowserRuns,
  browserHealth,
  purgeExpiredLiveSessions,
  runAgentBrowserAction,
  runBrowserStepsLocal,
  scrapeUrlsLocal,
  type BrowserStep,
} from '../services/browser.js';

const WORKER_TOKEN = config.browser.workerToken ?? '';
const PORT = Number(process.env.BROWSER_WORKER_PORT ?? 4100);
const HOST = process.env.BROWSER_WORKER_HOST ?? '0.0.0.0';

function tokenMatches(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createWorkerApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '12mb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (req.path === '/v1/health/live') {
      next();
      return;
    }
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    if (!tokenMatches(token, WORKER_TOKEN)) {
      res.status(401).json({ ok: false, error: { code: 'unauthorized', message: 'A valid worker token is required' } });
      return;
    }
    next();
  });

  app.get('/v1/health/live', (_req, res) => {
    res.json({ status: 'ok', service: 'lumo-browser-worker', time: new Date().toISOString() });
  });

  app.get('/v1/health', async (_req, res) => {
    try {
      const health = await browserHealth(false, null);
      res.json({
        ...health,
        service: 'lumo-browser-worker',
        activeRuns: activeBrowserRuns(),
        maxConcurrency: config.browser.maxConcurrency,
        uptimeSeconds: Math.round(process.uptime()),
        checkedAt: new Date().toISOString(),
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: { message: (error as Error).message } });
    }
  });

  app.post('/v1/run', async (req, res) => {
    try {
      const steps = Array.isArray(req.body?.steps) ? (req.body.steps as BrowserStep[]) : null;
      if (!steps || steps.length === 0) {
        res.status(400).json({ ok: false, error: { code: 'bad_request', message: 'steps must be a non-empty array' } });
        return;
      }
      const options = (req.body?.options ?? {}) as Record<string, any>;
      const result = await runBrowserStepsLocal(steps, {
        orgId: String(options.orgId ?? 'worker'),
        initialUrl: typeof options.initialUrl === 'string' ? options.initialUrl : undefined,
        viewport: options.viewport && typeof options.viewport === 'object' ? options.viewport : undefined,
        maxDurationMs: typeof options.maxDurationMs === 'number' ? options.maxDurationMs : undefined,
        allowedDomains: Array.isArray(options.allowedDomains) ? options.allowedDomains.map(String) : undefined,
        defaultTimeoutMs: typeof options.defaultTimeoutMs === 'number' ? options.defaultTimeoutMs : undefined,
        websiteId: typeof options.websiteId === 'string' ? options.websiteId : undefined,
        restoreStorageState: options.restoreStorageState,
        collectSessionState: Boolean(options.collectSessionState),
        skipOrgLimits: true,
        inlineArtifacts: true,
        collectedArtifacts: [],
        collectedExtractions: [],
      });
      // Never log or leak storage state in responses except to the authenticated backend.
      res.json({
        status: result.status,
        engine: result.engine,
        steps: result.steps,
        outputs: result.outputs,
        error: result.error,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        artifacts: (result.artifacts ?? []).map((artifact) => ({
          stepIndex: artifact.stepIndex,
          kind: artifact.kind,
          name: artifact.name,
          mimeType: artifact.mimeType,
          base64: artifact.buffer.toString('base64'),
        })),
        extractions: result.extractions ?? [],
        ...(result.storageState !== undefined ? { storageState: result.storageState } : {}),
      });
    } catch (error) {
      logger.warn('browser worker run failed', { error: (error as Error).message });
      res.status(500).json({ ok: false, error: { message: (error as Error).message.split('\n')[0].slice(0, 400) } });
    }
  });

  app.post('/v1/agent-action', async (req, res) => {
    try {
      const orgId = String(req.body?.orgId ?? '');
      const conversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId : null;
      const action = String(req.body?.action ?? '');
      const args = req.body?.args && typeof req.body.args === 'object' ? req.body.args : {};
      if (!orgId || !action) {
        res.status(400).json({ ok: false, error: { code: 'bad_request', message: 'orgId and action are required' } });
        return;
      }
      await purgeExpiredLiveSessions().catch(() => {});
      const context = req.body?.context && typeof req.body.context === 'object' ? req.body.context : {};
      const result = await runAgentBrowserAction(orgId, conversationId, action, args, { inlineArtifacts: true, localOnly: true, context });
      res.json(result);
    } catch (error) {
      const status = typeof (error as any).status === 'number' ? (error as any).status : 500;
      res.status(status).json({ ok: false, error: { message: (error as Error).message.split('\n')[0].slice(0, 400) } });
    }
  });

  app.post('/v1/scrape', async (req, res) => {
    try {
      const orgId = String(req.body?.orgId ?? 'worker');
      const url = String(req.body?.url ?? '');
      if (!url) {
        res.status(400).json({ ok: false, error: { code: 'bad_request', message: 'url is required' } });
        return;
      }
      const options = req.body?.options && typeof req.body.options === 'object' ? req.body.options : {};
      const result = await scrapeUrlsLocal(orgId, url, {
        maxPages: Number(options.maxPages ?? 1),
        selector: options.selector ? String(options.selector) : undefined,
      });
      res.json({ ok: true, result });
    } catch (error) {
      const status = typeof (error as any).status === 'number' ? (error as any).status : 500;
      res.status(status).json({ ok: false, error: { message: (error as Error).message.split('\n')[0].slice(0, 400) } });
    }
  });

  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: { code: 'not_found', message: 'Unknown worker route' } });
  });

  return app;
}

const invokedDirectly = process.argv[1] && /browser-worker\.(ts|js)$/.test(process.argv[1]);

if (invokedDirectly) {
  if (!WORKER_TOKEN) {
    logger.error('BROWSER_WORKER_TOKEN is required; refusing to start without authentication');
    process.exit(1);
  }
  const app = createWorkerApp();
  const server = http.createServer(app);
  server.requestTimeout = 300_000;
  server.headersTimeout = 66_000;
  server.keepAliveTimeout = 65_000;
  server.listen(PORT, HOST, () => {
    logger.info('lumo browser worker listening', {
      host: HOST,
      port: PORT,
      engines: config.browser.engines,
      headless: config.browser.headless,
      maxConcurrency: config.browser.maxConcurrency,
    });
  });
  const shutdown = (signal: string) => {
    logger.info(`browser worker received ${signal}, shutting down`);
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

export { config };
