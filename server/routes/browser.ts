import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  browserHealth,
  cancelLoginSession,
  completeLoginSession,
  createBrowserSession,
  createWebsite,
  deleteBrowserSession,
  deleteWebsite,
  disconnectBrowserSession,
  getAutomationOverview,
  getWebsite,
  listArtifacts,
  listBrowserSessions,
  listExtractedData,
  listWebsites,
  readArtifact,
  reconnectBrowserSession,
  startLoginSession,
  updateBrowserSession,
  updateWebsite,
  verifyBrowserSession,
} from '../services/browser.js';

export const browserRouter = Router();
browserRouter.use(requireAuth, requireOrg);

browserRouter.get(
  '/health',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    const force = req.query.probe === '1';
    res.json(await browserHealth(force, req.auth.orgId!));
  }),
);

browserRouter.get(
  '/overview',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json(await getAutomationOverview(req.auth.orgId!));
  }),
);

/* ------------------------------- Websites -------------------------------- */

const websiteSchema = z.object({
  name: z.string().min(1).max(160),
  url: z.string().min(1).max(1000),
  category: z.string().max(40).optional(),
  loginRequired: z.boolean().optional(),
  defaultTimeoutMs: z.number().int().min(1000).max(120000).optional(),
  allowedDomains: z.union([z.array(z.string().max(255)), z.string().max(2000)]).optional(),
  instructions: z.string().max(4000).nullable().optional(),
  defaultAccountId: z.string().uuid().nullable().optional(),
});

browserRouter.get(
  '/websites',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({ websites: await listWebsites(req.auth.orgId!) });
  }),
);

browserRouter.post(
  '/websites',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    const input = websiteSchema.parse(req.body);
    res.status(201).json(await createWebsite(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

browserRouter.get(
  '/websites/:id',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({ website: await getWebsite(req.auth.orgId!, req.params.id) });
  }),
);

browserRouter.patch(
  '/websites/:id',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    const input = websiteSchema.partial().parse(req.body);
    await updateWebsite(req.auth.orgId!, req.auth.user!.id, req.params.id, input);
    res.json({ website: await getWebsite(req.auth.orgId!, req.params.id) });
  }),
);

browserRouter.delete(
  '/websites/:id',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    await deleteWebsite(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

/* --------------------------- Browser accounts ---------------------------- */

browserRouter.get(
  '/sessions',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({ sessions: await listBrowserSessions(req.auth.orgId!) });
  }),
);

const sessionSchema = z.object({
  name: z.string().min(1).max(120),
  origin: z.string().max(500).optional(),
  websiteId: z.string().uuid().nullable().optional(),
  accountLabel: z.string().max(120).nullable().optional(),
  loginUrl: z.string().max(500).nullable().optional(),
  storageState: z.unknown().optional(),
});

browserRouter.post(
  '/sessions',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    const input = sessionSchema.parse(req.body);
    res.status(201).json(await createBrowserSession(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

browserRouter.patch(
  '/sessions/:id',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    const input = sessionSchema
      .partial()
      .pick({ name: true, websiteId: true, accountLabel: true, loginUrl: true })
      .parse(req.body ?? {});
    res.json(await updateBrowserSession(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

browserRouter.post(
  '/sessions/:id/verify',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    const result = await verifyBrowserSession(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json(result);
  }),
);

browserRouter.post(
  '/sessions/:id/reconnect',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    const input = z.object({ storageState: z.unknown().optional() }).parse(req.body ?? {});
    res.json(await reconnectBrowserSession(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

browserRouter.post(
  '/sessions/:id/disconnect',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    res.json(await disconnectBrowserSession(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

browserRouter.post(
  '/sessions/:id/login/start',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    res.json(await startLoginSession(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

browserRouter.post(
  '/sessions/:id/login/complete',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    res.json(await completeLoginSession(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

browserRouter.post(
  '/sessions/:id/login/cancel',
  requirePermission('workflow.run'),
  asyncHandler(async (req, res) => {
    res.json(await cancelLoginSession(req.auth.orgId!, req.auth.user!.id, req.params.id));
  }),
);

browserRouter.delete(
  '/sessions/:id',
  requirePermission('workflow.write'),
  asyncHandler(async (req, res) => {
    await deleteBrowserSession(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

/* --------------------------- Artifacts / data ---------------------------- */

browserRouter.get(
  '/artifacts',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({
      artifacts: await listArtifacts(
        req.auth.orgId!,
        typeof req.query.executionId === 'string' ? req.query.executionId : undefined,
        typeof req.query.kind === 'string' ? req.query.kind : undefined,
      ),
    });
  }),
);

browserRouter.get(
  '/artifacts/:id/download',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    const artifact = await readArtifact(req.auth.orgId!, req.params.id);
    res.setHeader('Content-Type', artifact.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(artifact.name)}"`);
    res.setHeader('Content-Length', String(artifact.buffer.length));
    res.send(artifact.buffer);
  }),
);

browserRouter.get(
  '/extracted',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    res.json({
      extracted: await listExtractedData(
        req.auth.orgId!,
        typeof req.query.executionId === 'string' ? req.query.executionId : undefined,
      ),
    });
  }),
);

browserRouter.get(
  '/extracted/export',
  requirePermission('workflow.read'),
  asyncHandler(async (req, res) => {
    const rows = await listExtractedData(
      req.auth.orgId!,
      typeof req.query.executionId === 'string' ? req.query.executionId : undefined,
    );
    const format = typeof req.query.format === 'string' ? req.query.format : 'json';
    if (format === 'csv') {
      const header = 'kind,output_variable,created_at,value\n';
      const body = rows
        .map((row: any) =>
          [row.kind, row.output_variable ?? '', row.created_at, JSON.stringify(row.data).replace(/"/g, '""')]
            .map((cell) => `"${String(cell).replace(/"/g, '""')}"`)
            .join(','),
        )
        .join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="browser-extracted.csv"');
      res.send(header + body);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="browser-extracted.json"');
    res.send(JSON.stringify(rows, null, 2));
  }),
);

export { ApiError };
