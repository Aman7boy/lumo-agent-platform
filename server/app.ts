import path from 'node:path';
import express from 'express';
import { config } from './config.js';
import { dbOne } from './db/index.js';
import { asyncHandler, errorHandler, notFoundHandler } from './lib/errors.js';
import { rateLimit } from './lib/rate-limit.js';
import { attachAuth } from './middleware/auth.js';
import { authRouter, invitationRouter } from './routes/auth.js';
import { orgsRouter } from './routes/orgs.js';
import { agentsRouter } from './routes/agents.js';
import { providersRouter, voiceRouter } from './routes/providers.js';
import { toolsRouter, integrationsRouter } from './routes/tools.js';
import { knowledgeRouter } from './routes/knowledge.js';
import { conversationsRouter } from './routes/conversations.js';
import { apiKeysRouter, deploymentsRouter } from './routes/deployments.js';
import { webhooksRouter } from './routes/webhooks.js';
import { workflowsRouter } from './routes/workflows.js';
import { insightsRouter, publicPlansRouter } from './routes/insights.js';
import { adminRouter } from './routes/admin.js';
import { apiV1Router, publicRouter, widgetScriptHandler } from './routes/public.js';
import { deliveryRouter } from './routes/delivery.js';
import { deliveryPublicRouter } from './routes/delivery-public.js';
import { logger } from './lib/logger.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    if (!req.path.startsWith('/embed') && !req.path.startsWith('/api/public') && req.path !== '/widget.js') {
      res.setHeader('X-Frame-Options', 'DENY');
    }
    if (config.isProduction && !req.path.startsWith('/api/public')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
      );
    }
    next();
  });

  // Public, unauthenticated surfaces (agent links, widgets, webhooks, public API)
  // are callable from customer websites and therefore need CORS.
  app.use(['/api/public', '/api/v1'], (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Keep the raw body for webhook signature checks (WhatsApp X-Hub-Signature-256).
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as any).rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(attachAuth);
  app.use('/api', rateLimit());

  app.get(
    '/health',
    asyncHandler(async (_req, res) => {
      let database = 'ok';
      try {
        await dbOne('SELECT 1');
      } catch {
        database = 'error';
      }
      res.status(database === 'ok' ? 200 : 503).json({
        status: database === 'ok' ? 'ok' : 'degraded',
        database,
        uptimeSeconds: Math.round(process.uptime()),
        env: config.env,
        time: new Date().toISOString(),
      });
    }),
  );

  app.get(
    '/api/health/live',
    asyncHandler(async (_req, res) => {
      res.status(200).json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()), env: config.env, time: new Date().toISOString() });
    }),
  );

  app.get(
    '/api/health/ready',
    asyncHandler(async (_req, res) => {
      let database = 'ok';
      try {
        await dbOne('SELECT 1');
      } catch {
        database = 'error';
      }
      res.status(database === 'ok' ? 200 : 503).json({
        status: database === 'ok' ? 'ok' : 'degraded',
        database,
        uptimeSeconds: Math.round(process.uptime()),
        env: config.env,
        time: new Date().toISOString(),
      });
    }),
  );

  // Also expose at /api/health for frontend API client compatibility
  app.get(
    '/api/health',
    asyncHandler(async (_req, res) => {
      let database = 'ok';
      try {
        await dbOne('SELECT 1');
      } catch {
        database = 'error';
      }
      res.status(database === 'ok' ? 200 : 503).json({
        status: database === 'ok' ? 'ok' : 'degraded',
        database,
        uptimeSeconds: Math.round(process.uptime()),
        env: config.env,
        time: new Date().toISOString(),
      });
    }),
  );

  app.get('/widget.js', widgetScriptHandler);

  app.use('/api/auth', authRouter);
  app.use('/api/invitations', invitationRouter);
  app.use('/api/orgs', orgsRouter);
  app.use('/api/agents', agentsRouter);
  app.use('/api/providers', providersRouter);
  app.use('/api/voice', voiceRouter);
  app.use('/api/tools', toolsRouter);
  app.use('/api/integrations', integrationsRouter);
  app.use('/api/knowledge', knowledgeRouter);
  app.use('/api/conversations', conversationsRouter);
  app.use('/api/deployments', deploymentsRouter);
  app.use('/api/delivery', deliveryRouter);
  app.use('/api/api-keys', apiKeysRouter);
  app.use('/api/webhooks', webhooksRouter);
  app.use('/api/workflows', workflowsRouter);
  app.use('/api/dashboard', insightsRouter);
  app.use('/api/public', publicPlansRouter);
  app.use('/api/public/delivery', deliveryPublicRouter);
  app.use('/api/public', publicRouter);
  app.use('/api/v1', apiV1Router);
  app.use('/api/admin', adminRouter);

  if (config.isProduction) {
    const clientDir = path.resolve(process.cwd(), 'dist/client');
    app.use(express.static(clientDir, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api|health|widget\.js).*/, (_req, res) => {
      res.sendFile(path.join(clientDir, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  logger.debug('express app configured');
  return app;
}
