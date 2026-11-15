import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  addFileSource,
  addTextSource,
  addUrlSource,
  deleteSource,
  embeddingStatus,
  getSource,
  listSources,
  reindexSource,
  setEmbeddingConfig,
} from '../services/knowledge.js';
import { knowledgeStats, searchKnowledge } from '../services/retrieval.js';

export const knowledgeRouter = Router();
knowledgeRouter.use(requireAuth, requireOrg);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes } });

knowledgeRouter.get(
  '/',
  requirePermission('knowledge.read'),
  asyncHandler(async (req, res) => {
    const [sources, stats, embedding] = await Promise.all([
      listSources(req.auth.orgId!),
      knowledgeStats(req.auth.orgId!),
      embeddingStatus(req.auth.orgId!),
    ]);
    res.json({ sources, stats, embedding });
  }),
);

knowledgeRouter.post(
  '/text',
  requirePermission('knowledge.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ name: z.string().min(1).max(200), text: z.string().min(1), description: z.string().max(500).optional() })
      .parse(req.body);
    res.status(201).json(await addTextSource(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

knowledgeRouter.post(
  '/url',
  requirePermission('knowledge.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ name: z.string().max(200).optional(), url: z.string().url().max(2000) }).parse(req.body);
    res.status(201).json(await addUrlSource(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

knowledgeRouter.post(
  '/upload',
  requirePermission('knowledge.write'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: { code: 'bad_request', message: 'Select a file to upload' } });
      return;
    }
    const result = await addFileSource(req.auth.orgId!, req.auth.user!.id, req.file, String(req.body?.description ?? ''));
    res.status(201).json(result);
  }),
);

knowledgeRouter.post(
  '/search',
  requirePermission('knowledge.read'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ query: z.string().min(1), agentId: z.string().uuid().optional(), limit: z.number().int().min(1).max(20).optional() })
      .parse(req.body);
    const hits = await searchKnowledge(req.auth.orgId!, {
      query: input.query,
      agentId: input.agentId ?? null,
      limit: input.limit,
    });
    res.json({ results: hits });
  }),
);

knowledgeRouter.get(
  '/:id',
  requirePermission('knowledge.read'),
  asyncHandler(async (req, res) => {
    res.json(await getSource(req.auth.orgId!, req.params.id));
  }),
);

knowledgeRouter.delete(
  '/:id',
  requirePermission('knowledge.delete'),
  asyncHandler(async (req, res) => {
    await deleteSource(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

knowledgeRouter.post(
  '/:id/reindex',
  requirePermission('knowledge.write'),
  asyncHandler(async (req, res) => {
    await reindexSource(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

knowledgeRouter.patch(
  '/embedding/config',
  requirePermission('knowledge.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({ providerId: z.string().uuid().nullable(), model: z.string().max(200).nullable().optional() })
      .parse(req.body);
    const result = await setEmbeddingConfig(req.auth.orgId!, req.auth.user!.id, input);
    res.json({ embedding: result ?? { mode: 'builtin' } });
  }),
);
