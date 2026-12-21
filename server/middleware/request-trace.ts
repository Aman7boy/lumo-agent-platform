import type { RequestHandler } from 'express';
import { emptyTrace, newRequestId, runWithTrace, patchTrace } from '../lib/request-context.js';
import { logger } from '../lib/logger.js';

/**
 * Step 1: request tracing. Runs first. It makes one request id, stores the
 * trace in AsyncLocalStorage, and writes one structured log line when the
 * response ends. The line carries requestId, time, userId, workspaceId,
 * agentId, route, status code, and the error code when the response fails.
 * It never logs cookies, tokens, or bodies.
 */
export const requestTrace: RequestHandler = (req, res, next) => {
  const requestId = newRequestId(req);
  const trace = emptyTrace(requestId, req.path);
  res.setHeader('x-request-id', requestId);
  runWithTrace(trace, () => {
    res.on('finish', () => {
      patchTrace({ statusCode: res.statusCode, route: req.path });
      logger.info('request completed', {
        requestId: trace.requestId,
        timestamp: trace.timestamp,
        userId: trace.userId,
        sessionId: trace.sessionId,
        workspaceId: trace.workspaceId,
        agentId: trace.agentId,
        method: req.method,
        route: trace.route,
        statusCode: res.statusCode,
        errorReason: trace.errorReason,
        tokenAgeSeconds: trace.tokenAgeSeconds,
        tokenExpiresAt: trace.tokenExpiresAt,
      });
    });
    res.on('close', () => {
      if (!res.writableEnded) patchTrace({ statusCode: res.statusCode });
    });
    next();
  });
};
