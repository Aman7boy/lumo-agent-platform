import { dbQuery } from '../../db/index.js';
import { engineStatus } from './engine.js';
import { ocrWorkerState } from './index.js';

/**
 * Platform-owner view of OCR. Reads the real engine state plus the document
 * records and job queue. No file content and no credential is returned.
 */

export interface OcrPlatformStatus {
  engine: Awaited<ReturnType<typeof engineStatus>>;
  worker: Awaited<ReturnType<typeof ocrWorkerState>>;
  queue: { type: string; status: string; count: number }[];
  documents: {
    total: number;
    ready: number;
    processing: number;
    reviewRequired: number;
    failed: number;
    pages: number;
    telegram: number;
  };
  performance: {
    averageProcessingMs: number | null;
    medianProcessingMs: number | null;
    sampleSize: number;
    last24hAverageMs: number | null;
  };
  providers: { provider: string; documents: number; averageMs: number | null }[];
  languages: { language: string; documents: number }[];
  failures: {
    id: string;
    name: string;
    orgName: string;
    failureCode: string | null;
    error: string | null;
    createdAt: string;
  }[];
  failureReasons: { code: string; count: number }[];
  checkedAt: string;
}

const PROCESSING = ['queued', 'validating', 'extracting', 'ocr_processing', 'language_detection', 'normalizing', 'classifying', 'structured_extraction', 'indexing'];

export async function ocrPlatformStatus(): Promise<OcrPlatformStatus> {
  const [engine, worker] = await Promise.all([engineStatus(), ocrWorkerState()]);

  const [queue, totals, performance, providers, languages, failures, reasons] = await Promise.all([
    dbQuery<{ type: string; status: string; count: number }>(
      `SELECT type, status, COUNT(*)::int AS count FROM jobs WHERE type LIKE 'ocr.%' GROUP BY 1,2 ORDER BY 1,2`,
    ),
    dbQuery<{
      total: number;
      ready: number;
      processing: number;
      review_required: number;
      failed: number;
      pages: number;
      telegram: number;
    }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
              COUNT(*) FILTER (WHERE status = ANY($1))::int AS processing,
              COUNT(*) FILTER (WHERE status = 'review_required')::int AS review_required,
              COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
              COALESCE(SUM(page_count), 0)::int AS pages,
              COUNT(*) FILTER (WHERE source = 'telegram')::int AS telegram
       FROM ocr_documents`,
      [PROCESSING],
    ),
    dbQuery<{ avg_ms: number | null; median_ms: number | null; samples: number; recent_avg: number | null }>(
      `SELECT AVG(processing_ms)::float AS avg_ms,
              PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY processing_ms)::float AS median_ms,
              COUNT(*)::int AS samples,
              AVG(processing_ms) FILTER (WHERE created_at > now() - interval '24 hours')::float AS recent_avg
       FROM ocr_documents
       WHERE processing_ms IS NOT NULL AND created_at > now() - interval '30 days'`,
    ),
    dbQuery<{ provider: string | null; documents: number; avg_ms: number | null }>(
      `SELECT ocr_provider AS provider, COUNT(*)::int AS documents, AVG(processing_ms)::float AS avg_ms
       FROM ocr_documents WHERE ocr_provider IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`,
    ),
    dbQuery<{ language: string | null; documents: number }>(
      `SELECT COALESCE(language_override, language) AS language, COUNT(*)::int AS documents
       FROM ocr_documents WHERE COALESCE(language_override, language) IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`,
    ),
    dbQuery<{ id: string; name: string; org_name: string | null; failure_code: string | null; status_error: string | null; created_at: string }>(
      `SELECT d.id, d.name, o.name AS org_name, d.failure_code, d.status_error, d.created_at
       FROM ocr_documents d LEFT JOIN organizations o ON o.id = d.org_id
       WHERE d.status = 'failed' ORDER BY d.created_at DESC LIMIT 20`,
    ),
    dbQuery<{ code: string | null; count: number }>(
      `SELECT failure_code AS code, COUNT(*)::int AS count
       FROM ocr_documents WHERE status = 'failed' AND created_at > now() - interval '30 days'
       GROUP BY 1 ORDER BY 2 DESC`,
    ),
  ]);

  const row = totals.rows[0];
  const perf = performance.rows[0];
  const round = (value: number | null | undefined) => (value == null ? null : Math.round(value));
  return {
    engine,
    worker,
    queue: queue.rows,
    documents: {
      total: row?.total ?? 0,
      ready: row?.ready ?? 0,
      processing: row?.processing ?? 0,
      reviewRequired: row?.review_required ?? 0,
      failed: row?.failed ?? 0,
      pages: row?.pages ?? 0,
      telegram: row?.telegram ?? 0,
    },
    performance: {
      averageProcessingMs: round(perf?.avg_ms),
      medianProcessingMs: round(perf?.median_ms),
      sampleSize: perf?.samples ?? 0,
      last24hAverageMs: round(perf?.recent_avg),
    },
    providers: providers.rows.map((item) => ({
      provider: item.provider ?? 'unknown',
      documents: item.documents,
      averageMs: round(item.avg_ms),
    })),
    languages: languages.rows.map((item) => ({ language: item.language ?? 'undetermined', documents: item.documents })),
    failures: failures.rows.map((item) => ({
      id: item.id,
      name: item.name,
      orgName: item.org_name ?? 'unknown workspace',
      failureCode: item.failure_code,
      error: item.status_error,
      createdAt: item.created_at,
    })),
    failureReasons: reasons.rows.map((item) => ({ code: item.code ?? 'unknown', count: item.count })),
    checkedAt: new Date().toISOString(),
  };
}
