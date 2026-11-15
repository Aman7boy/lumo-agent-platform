import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  addModel,
  createProvider,
  deleteModel,
  deleteProvider,
  discoverModels,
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
} from '../services/voice.js';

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

providersRouter.post(
  '/',
  requirePermission('provider.write'),
  asyncHandler(async (req, res) => {
    const input = providerSchema.parse(req.body);
    const result = await createProvider({ orgId: req.auth.orgId!, userId: req.auth.user!.id }, input);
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
