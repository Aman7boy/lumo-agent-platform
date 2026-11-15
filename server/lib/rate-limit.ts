import type { RequestHandler } from 'express';
import { config } from '../config.js';
import { ApiError } from './errors.js';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();

function sweep(now: number) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

export function clientIp(req: { ip?: string; headers: Record<string, unknown> }): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0]!.trim();
  }
  return req.ip ?? 'unknown';
}

/**
 * Fixed-window limiter. Single-node deployments only; swap the store for Redis
 * when running more than one API process.
 */
export function rateLimit(options: { max?: number; windowMs?: number; key?: (req: any) => string } = {}): RequestHandler {
  const max = options.max ?? config.rateLimit.max;
  const windowMs = options.windowMs ?? config.rateLimit.windowMs;
  return (req, res, next) => {
    const now = Date.now();
    sweep(now);
    const identity = options.key ? options.key(req) : clientIp(req);
    const bucketKey = `${req.baseUrl}${req.path}:${identity}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      next(ApiError.tooMany('Too many requests — please slow down'));
      return;
    }
    next();
  };
}

export const authRateLimit = rateLimit({ max: config.rateLimit.authMax, windowMs: 60_000 });
