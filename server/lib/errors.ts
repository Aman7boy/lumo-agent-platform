import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from './logger.js';
import { patchTrace, traceOf } from './request-context.js';

export class ApiError extends Error {
  status: number;
  /** Stable machine code, for example `csrf_failed`. Never a bare `forbidden` for new denials. */
  code: string;
  /** Short snake-case reason. Shown to the user and written to the trace log. */
  reason: string;
  details?: unknown;

  constructor(status: number, message: string, code = 'error', details?: unknown, reason?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason ?? code;
    this.details = details;
  }

  static badRequest(message: string, details?: unknown) {
    return new ApiError(400, message, 'bad_request', details);
  }
  static unauthorized(message = 'Authentication required') {
    return new ApiError(401, message, 'unauthorized');
  }
  static forbidden(message = 'You do not have permission to perform this action', reason = 'forbidden') {
    return new ApiError(403, message, reason, undefined, reason);
  }
  static notFound(message = 'Not found') {
    return new ApiError(404, message, 'not_found');
  }
  static conflict(message: string) {
    return new ApiError(409, message, 'conflict');
  }
  static tooMany(message = 'Too many requests') {
    return new ApiError(429, message, 'rate_limited');
  }
  static upstream(message: string, details?: unknown) {
    return new ApiError(502, message, 'upstream_error', details);
  }
}

/** Node-level socket failures that mean "the database link dropped", not a bug
 *  in the request. They are retryable, so they must answer 503, never 500 or
 *  an unhandled rejection. */
const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

/** PostgreSQL SQLSTATE class 08 (connection exception), plus admin shutdown and
 *  "too many connections". */
const CONNECTION_SQL_STATES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '53400',
  '3D000',
]);

const CONNECTION_MESSAGES = [
  'connection terminated',
  'connection timeout',
  'timeout exceeded when trying to connect',
  'client has encountered a connection error',
  'server closed the connection unexpectedly',
  'socket hang up',
];

export function isDatabaseUnavailable(error: unknown): boolean {
  const err = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof err?.code === 'string' ? err.code : '';
  if (CONNECTION_ERROR_CODES.has(code) || CONNECTION_SQL_STATES.has(code)) return true;
  const message = typeof err?.message === 'string' ? err.message.toLowerCase() : '';
  return CONNECTION_MESSAGES.some((fragment) => message.includes(fragment));
}

export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function requestIdOf(req: Request): string | null {
  return traceOf()?.requestId ?? (req.headers['x-request-id'] as string | undefined) ?? null;
}

export function errorBody(code: string, reason: string, message: string, req: Request, details?: unknown) {
  return {
    error: {
      code,
      reason,
      message,
      ...(details !== undefined ? { details } : {}),
      requestId: requestIdOf(req),
    },
  };
}

export function notFoundHandler(req: Request, res: Response) {
  patchTrace({ statusCode: 404, errorReason: 'not_found', route: req.path });
  res.status(404).json(errorBody('not_found', 'not_found', 'Endpoint not found', req));
}

export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction) {
  // The browser/proxy closed the connection; there is nobody to answer. Only
  // the response side matters here: Node's streams auto-destroy a request once
  // its body is fully read, so `req.destroyed` is true for every POST and must
  // never be used to skip an answer.
  if (res.writableEnded || res.headersSent || res.socket?.destroyed) return;
  const bodyError = error as { type?: string; status?: number; message?: string };
  if (bodyError?.type === 'entity.too.large') {
    patchTrace({ statusCode: 413, errorReason: 'payload_too_large', route: req.path });
    res.status(413).json(errorBody('payload_too_large', 'payload_too_large', 'Request body is too large', req));
    return;
  }
  if (bodyError?.type === 'entity.parse.failed') {
    patchTrace({ statusCode: 400, errorReason: 'bad_request', route: req.path });
    res.status(400).json(errorBody('bad_request', 'bad_request', 'Request body is not valid JSON', req));
    return;
  }
  if (error instanceof ZodError) {
    patchTrace({ statusCode: 400, errorReason: 'validation_error', route: req.path });
    res.status(400).json(errorBody('validation_error', 'validation_error', 'Request validation failed', req,
      error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))));
    return;
  }
  if (error instanceof ApiError) {
    patchTrace({ statusCode: error.status, errorReason: error.reason, route: req.path });
    if (error.status === 403) {
      logger.warn('forbidden request rejected', {
        code: error.code, reason: error.reason,
        requestId: requestIdOf(req),
        userId: traceOf()?.userId ?? null,
        workspaceId: traceOf()?.workspaceId ?? null,
        agentId: traceOf()?.agentId ?? null,
        path: req.originalUrl, method: req.method,
      });
    }
    res.status(error.status).json(errorBody(error.code, error.reason, error.message, req, error.details));
    return;
  }
  const message = error instanceof Error ? error.message : 'Unexpected error';
  const pgCode = (error as { code?: string })?.code;
  if (pgCode === '23505') {
    patchTrace({ statusCode: 409, errorReason: 'conflict', route: req.path });
    res.status(409).json(errorBody('conflict', 'conflict', 'That record already exists', req));
    return;
  }
  if (pgCode === '23503') {
    patchTrace({ statusCode: 409, errorReason: 'conflict', route: req.path });
    res.status(409).json(errorBody('conflict', 'conflict', 'Related record is missing or still in use', req));
    return;
  }
  // A dropped Neon/pg socket is a temporary outage. Answer 503 with a clear,
  // honest message so the client can retry; never let it become a 500 or a
  // crashed process.
  if (isDatabaseUnavailable(error)) {
    logger.warn('database connection unavailable', {
      path: req.path,
      method: req.method,
      error: message,
      code: pgCode,
    });
    patchTrace({ statusCode: 503, errorReason: 'database_unavailable', route: req.path });
    res.status(503).json(errorBody('database_unavailable', 'database_unavailable', 'The database is temporarily unavailable. Try again in a moment.', req));
    return;
  }
  logger.error('unhandled request error', {
    path: req.path,
    method: req.method,
    error: message,
    stack: error instanceof Error ? error.stack : undefined,
  });
  patchTrace({ statusCode: 500, errorReason: 'internal_error', route: req.path });
  res.status(500).json(errorBody('internal_error', 'internal_error', 'Something went wrong on our side', req));
}
