import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from './logger.js';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, message: string, code = 'error', details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static badRequest(message: string, details?: unknown) {
    return new ApiError(400, message, 'bad_request', details);
  }
  static unauthorized(message = 'Authentication required') {
    return new ApiError(401, message, 'unauthorized');
  }
  static forbidden(message = 'You do not have permission to perform this action') {
    return new ApiError(403, message, 'forbidden');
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

export function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function notFoundHandler(_req: Request, res: Response) {
  res.status(404).json({ error: { code: 'not_found', message: 'Endpoint not found' } });
}

export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction) {
  if (res.headersSent) return;
  if (error instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'validation_error',
        message: 'Request validation failed',
        details: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      },
    });
    return;
  }
  if (error instanceof ApiError) {
    res.status(error.status).json({
      error: { code: error.code, message: error.message, details: error.details ?? undefined },
    });
    return;
  }
  const message = error instanceof Error ? error.message : 'Unexpected error';
  const pgCode = (error as { code?: string })?.code;
  if (pgCode === '23505') {
    res.status(409).json({ error: { code: 'conflict', message: 'That record already exists' } });
    return;
  }
  if (pgCode === '23503') {
    res.status(409).json({ error: { code: 'conflict', message: 'Related record is missing or still in use' } });
    return;
  }
  logger.error('unhandled request error', {
    path: req.path,
    method: req.method,
    error: message,
    stack: error instanceof Error ? error.stack : undefined,
  });
  res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong on our side' } });
}
