import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { config } from '../config.js';
import { asyncHandler } from '../lib/errors.js';
import { requireAuth, requireOrg, requirePermission } from '../middleware/auth.js';
import {
  createDocument,
  deleteDocument,
  documentStats,
  getDocument,
  getPage,
  listDocuments,
  ocrCapabilities,
  processDocumentJob,
  readDocumentFile,
  reprocessDocument,
  reviewDocument,
  updateOcrSettings,
} from '../services/ocr/index.js';
import { getOcrSettings } from '../services/ocr/settings.js';
import { OCR_LANGUAGES } from '../services/ocr/types.js';

export const documentsRouter = Router();
documentsRouter.use(requireAuth, requireOrg);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes } });
const languageSchema = z.enum(OCR_LANGUAGES);

function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'document';
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename.slice(0, 200))}`;
}

documentsRouter.get(
  '/',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    const query = z
      .object({
        query: z.string().max(300).optional(),
        status: z.string().max(40).optional(),
        language: languageSchema.optional(),
        category: z.string().max(40).optional(),
        source: z.enum(['upload', 'telegram', 'api']).optional(),
        from: z.string().max(40).optional(),
        to: z.string().max(40).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      })
      .parse(req.query);
    res.json(await listDocuments(req.auth.orgId!, query));
  }),
);

documentsRouter.get(
  '/stats',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    res.json(await documentStats(req.auth.orgId!));
  }),
);

documentsRouter.get(
  '/capabilities',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    res.json(await ocrCapabilities(req.auth.orgId!));
  }),
);

documentsRouter.get(
  '/settings',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    res.json({ settings: await getOcrSettings(req.auth.orgId!) });
  }),
);

documentsRouter.patch(
  '/settings',
  requirePermission('org.update'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        enabled: z.boolean().optional(),
        primaryProvider: z.enum(['auto', 'tesseract', 'http', 'ai_vision']).optional(),
        fallbackProvider: z.enum(['none', 'tesseract', 'http', 'ai_vision']).optional(),
        automaticTelegram: z.boolean().optional(),
        languages: z.array(languageSchema).max(4).optional(),
        defaultLanguage: languageSchema.nullable().optional(),
        maxFileMb: z.number().int().min(1).max(100).optional(),
        maxPdfPages: z.number().int().min(1).max(500).optional(),
        autoClassify: z.boolean().optional(),
        autoExtract: z.boolean().optional(),
        requireReview: z.boolean().optional(),
        visionProviderId: z.string().uuid().nullable().optional(),
        visionModel: z.string().max(200).nullable().optional(),
        visionLanguages: z.array(languageSchema).max(4).optional(),
      })
      .parse(req.body);
    res.json({ settings: await updateOcrSettings(req.auth.orgId!, input) });
  }),
);

documentsRouter.post(
  '/upload',
  requirePermission('document.write'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: { code: 'bad_request', message: 'Select a document to upload' } });
      return;
    }
    const language = typeof req.body?.language === 'string' && OCR_LANGUAGES.includes(req.body.language) ? req.body.language : null;
    const result = await createDocument(req.auth.orgId!, req.auth.user!.id, {
      name: req.file.originalname,
      mimeType: req.file.mimetype || 'application/octet-stream',
      buffer: req.file.buffer,
      source: 'upload',
      forceLanguage: language,
    });
    res.status(201).json(result);
  }),
);

documentsRouter.get(
  '/:id/download',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    const file = await readDocumentFile(req.auth.orgId!, req.params.id);
    res.setHeader('content-type', file.mimeType);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-disposition', contentDisposition(file.name));
    res.setHeader('cache-control', 'private, no-store');
    res.send(file.buffer);
  }),
);

documentsRouter.get(
  '/:id/pages/:pageNumber',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    res.json(await getPage(req.auth.orgId!, req.params.id, Number(req.params.pageNumber)));
  }),
);

documentsRouter.get(
  '/:id',
  requirePermission('document.read'),
  asyncHandler(async (req, res) => {
    res.json(await getDocument(req.auth.orgId!, req.params.id));
  }),
);

documentsRouter.patch(
  '/:id/review',
  requirePermission('document.write'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        languageOverride: languageSchema.nullable().optional(),
        classification: z
          .enum([
            'invoice',
            'receipt',
            'contract',
            'identity_document',
            'application_form',
            'business_document',
            'financial_statement',
            'letter',
            'report',
            'other',
          ])
          .nullable()
          .optional(),
        pageTexts: z
          .array(z.object({ pageNumber: z.number().int().min(1), text: z.string().max(500000) }))
          .max(200)
          .optional(),
        fields: z
          .array(z.object({ name: z.string().min(1).max(100), value: z.string().max(2000).nullable(), reviewStatus: z.enum(['unreviewed', 'confirmed', 'corrected', 'missing']).optional() }))
          .max(100)
          .optional(),
        markReviewed: z.boolean().optional(),
      })
      .parse(req.body);
    res.json(await reviewDocument(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

documentsRouter.post(
  '/:id/reprocess',
  requirePermission('document.write'),
  asyncHandler(async (req, res) => {
    const input = z.object({ languages: z.array(languageSchema).max(4).optional() }).parse(req.body ?? {});
    res.status(202).json(await reprocessDocument(req.auth.orgId!, req.auth.user!.id, req.params.id, input));
  }),
);

documentsRouter.delete(
  '/:id',
  requirePermission('document.delete'),
  asyncHandler(async (req, res) => {
    await deleteDocument(req.auth.orgId!, req.auth.user!.id, req.params.id);
    res.json({ ok: true });
  }),
);

/** Internal/manual processing trigger for operators in non-worker deployments. */
documentsRouter.post(
  '/:id/process',
  requirePermission('document.write'),
  asyncHandler(async (req, res) => {
    await processDocumentJob(req.auth.orgId!, req.params.id);
    res.json({ ok: true });
  }),
);
