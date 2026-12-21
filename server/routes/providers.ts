import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { asyncHandler, ApiError } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  addModel,
  createProvider,
  createProviderFromCatalog,
  deleteModel,
  deleteProvider,
  discoverModels,
  listProviderCatalog,
  listProviderModels,
  listProviders,
  testProvider,
  updateProvider,
} from '../services/providers.js';
import {
  addVoiceModel,
  createVoiceProvider,
  deleteVoiceModel,
  deleteVoiceProvider,
  listVoiceModels,
  listVoiceProviders,
  synthesiseForAgent,
  testVoiceProvider,
  updateVoiceProvider,
  voiceProviderOptions,
  voiceStatus,
} from '../services/voice.js';
import { resolveSttProvider, transcribeForOrg } from '../services/stt.js';

export const providersRouter = Router();
providersRouter.use(requireAuth, requireOrg);

const providerSchema = z.object({
  name: z.string().min(2).max(120),
  kind: z.enum(['openai', 'openai_compatible', 'anthropic', 'gemini', 'ollama']),
  baseUrl: z.string().url().max(500).nullable().optional(),
  apiKey: z.string().max(4000).nullable().optional(),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().min(1000).max(300000).optional(),
  capabilities: z.array(z.string()).optional(),
  models: z
    .array(
      z.object({
        modelId: z.string().min(1).max(200),
        displayName: z.string().max(200).optional(),
        contextWindow: z.number().int().positive().optional(),
        capabilities: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

providersRouter.get(
  '/',
  requirePermission('provider.read'),
  asyncHandler(async (req, res) => {
    res.json({ providers: await listProviders(req.auth.orgId!) });
  }),
);

providersRouter.get(
  '/catalog',
  requirePermission('provider.read'),
  asyncHandler(async (req, res) => {
    res.json({ catalog: await listProviderCatalog(req.auth.orgId!) });
  }),
);

providersRouter.post(
  '/',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const input = providerSchema.parse(req.body);
    const result = await createProvider({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, input);
    res.status(201).json(result);
  }),
);

providersRouter.post(
  '/catalog/:catalogId',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().min(2).max(120).optional(),
        apiKey: z.string().max(4000).nullable().optional(),
        baseUrl: z.string().url().max(500).nullable().optional(),
        extraHeaders: z.record(z.string(), z.string()).optional(),
        models: z.array(z.string().max(300)).optional(),
      })
      .parse(req.body ?? {});
    const result = await createProviderFromCatalog(
      { orgId: req.auth.orgId!, userId: req.auth.user!.id },
      req.params.catalogId,
      input,
    );
    res.status(201).json(result);
  }),
);

providersRouter.patch(
  '/:id',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const input = providerSchema.partial().extend({ isEnabled: z.boolean().optional() }).parse(req.body);
    await updateProvider({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, req.params.id, input);
    res.json({ ok: true });
  }),
);

providersRouter.delete(
  '/:id',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    await deleteProvider({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, req.params.id);
    res.json({ ok: true });
  }),
);

providersRouter.post(
  '/:id/test',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const result = await testProvider({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

providersRouter.get(
  '/:id/models',
  requirePermission('provider.read'),
  asyncHandler(async (req, res) => {
    res.json({ models: await listProviderModels(req.auth.orgId!, req.params.id) });
  }),
);

providersRouter.post(
  '/:id/models',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        modelId: z.string().min(1).max(200),
        displayName: z.string().max(200).optional(),
        contextWindow: z.number().int().positive().optional(),
        isEmbedding: z.boolean().optional(),
      })
      .parse(req.body);
    await addModel(req.auth.orgId!, req.params.id, input);
    res.status(201).json({ models: await listProviderModels(req.auth.orgId!, req.params.id) });
  }),
);

providersRouter.post(
  '/:id/discover',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const result = await discoverModels({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, req.params.id);
    res.json({ ...result, models: await listProviderModels(req.auth.orgId!, req.params.id) });
  }),
);

providersRouter.delete(
  '/:id/models/:modelId',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    await deleteModel(req.auth.orgId!, req.params.id, req.params.modelId);
    res.json({ models: await listProviderModels(req.auth.orgId!, req.params.id) });
  }),
);

export const voiceRouter = Router();
voiceRouter.use(requireAuth, requireOrg);

const voiceProviderSchema = z.object({
  name: z.string().min(2).max(120),
  kind: z.enum(['elevenlabs', 'openai', 'google', 'deepgram', 'cartesia', 'custom']),
  baseUrl: z.string().url().max(500).nullable().optional(),
  apiKey: z.string().max(4000).nullable().optional(),
  extraHeaders: z.record(z.string(), z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
  isEnabled: z.boolean().optional(),
});

voiceRouter.get(
  '/providers',
  requirePermission('voice.read'),
  asyncHandler(async (req, res) => {
    res.json({ providers: await listVoiceProviders(req.auth.orgId!) });
  }),
);

voiceRouter.get(
  '/options',
  requirePermission('voice.read'),
  asyncHandler(async (req, res) => {
    res.json({ providers: await voiceProviderOptions(req.auth.orgId!) });
  }),
);

voiceRouter.post(
  '/providers',
  requirePermission('voice.write'),
  asyncHandler(async (req, res) => {
    const input = voiceProviderSchema.parse(req.body);
    res.status(201).json(await createVoiceProvider(req.auth.orgId!, req.auth.user!.id, input));
  }),
);

voiceRouter.patch(
  '/providers/:id',
  requirePermission('voice.write'),
  asyncHandler(async (req, res) => {
    await updateVoiceProvider(req.auth.orgId!, req.auth.user!.id, req.params.id, voiceProviderSchema.partial().parse(req.body));
    res.json({ ok: true });
  }),
);

voiceRouter.delete(
  '/providers/:id',
  requirePermission('voice.write'),
  asyncHandler(async (req, res) => {
    await deleteVoiceProvider(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

voiceRouter.post(
  '/providers/:id/test',
  requirePermission('voice.write'),
  asyncHandler(async (req, res) => {
    const result = await testVoiceProvider(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.status(result.ok ? 200 : 502).json(result);
  }),
);

voiceRouter.get(
  '/providers/:id/voices',
  requirePermission('voice.read'),
  asyncHandler(async (req, res) => {
    res.json({ voices: await listVoiceModels(req.auth.orgId!, req.params.id) });
  }),
);

voiceRouter.post(
  '/providers/:id/voices',
  requirePermission('voice.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        voiceId: z.string().min(1).max(200),
        displayName: z.string().max(200).optional(),
        language: z.string().max(20).optional(),
        gender: z.string().max(30).optional(),
      })
      .parse(req.body);
    await addVoiceModel(req.auth.orgId!, req.params.id, input);
    res.status(201).json({ voices: await listVoiceModels(req.auth.orgId!, req.params.id) });
  }),
);

voiceRouter.delete(
  '/providers/:id/voices/:voiceId',
  requirePermission('voice.write'),
  asyncHandler(async (req, res) => {
    await deleteVoiceModel(req.auth.orgId!, req.params.id, req.params.voiceId);
    res.json({ voices: await listVoiceModels(req.auth.orgId!, req.params.id) });
  }),
);

const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes } });

voiceRouter.get(
  '/status',
  requirePermission('voice.read'),
  asyncHandler(async (req, res) => {
    res.json(await voiceStatus(req.auth.orgId!));
  }),
);

/** Transcribe audio with the workspace's default operational STT provider. */
voiceRouter.post(
  '/stt/transcribe',
  requirePermission('voice.write'),
  audioUpload.single('file'),
  asyncHandler(async (req, res) => {
    let audio: Buffer | null = req.file?.buffer ?? null;
    let mimeType = req.file?.mimetype ?? 'audio/wav';
    if (!audio && typeof req.body?.audioBase64 === 'string') {
      audio = Buffer.from(req.body.audioBase64, 'base64');
      mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'audio/wav';
    }
    if (!audio?.length) {
      res.status(400).json({ error: { code: 'bad_request', message: 'Upload an audio file in the file field or send audioBase64' } });
      return;
    }
    const resolved = await resolveSttProvider(req.auth.orgId!);
    if (!resolved) {
      res.status(400).json({ error: { code: 'no_stt_provider', message: 'No operational STT provider is configured in this workspace.' } });
      return;
    }
    const language = typeof req.body?.language === 'string' ? req.body.language : undefined;
    let durationSeconds: number | undefined;
    if (req.body?.durationSeconds !== undefined && req.body.durationSeconds !== null && req.body.durationSeconds !== '') {
      durationSeconds = Number(req.body.durationSeconds);
      if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
        throw ApiError.badRequest('durationSeconds must be a non-negative number.');
      }
    }
    const result = await transcribeForOrg(req.auth.orgId!, audio, mimeType, resolved.id, language, durationSeconds);
    res.json({ ...result, provider: resolved.name });
  }),
);

voiceRouter.post(
  '/synthesize',
  requirePermission('agent.run'),
  asyncHandler(async (req, res) => {
    const input = z.object({ agentId: z.string().uuid(), text: z.string().min(1).max(4000) }).parse(req.body);
    const audio = await synthesiseForAgent(req.auth.orgId!, input.agentId, input.text);
    res.setHeader('Content-Type', audio.contentType);
    res.setHeader('Content-Length', String(audio.buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(audio.buffer);
  }),
);
