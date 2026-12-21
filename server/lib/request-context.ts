import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

/**
 * Per-request trace context. One request id and one trace record travel with
 * every log line. The id comes from the caller header when the value is
 * short and safe. Otherwise the server makes a new one. The response always
 * returns the id in the `x-request-id` header.
 */
export interface RequestTrace {
  requestId: string;
  timestamp: string;
  userId: string | null;
  sessionId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  route: string;
  statusCode: number | null;
  errorReason: string | null;
  tokenAgeSeconds: number | null;
  tokenExpiresAt: string | null;
}

const store = new AsyncLocalStorage<RequestTrace>();

export function newRequestId(req: { headers?: Record<string, unknown> }): string {
  const supplied = req.headers?.['x-request-id'];
  if (typeof supplied === 'string' && supplied.length >= 8 && supplied.length <= 128 && /^[A-Za-z0-9._-]+$/.test(supplied)) {
    return supplied;
  }
  return crypto.randomUUID();
}

export function emptyTrace(requestId: string, route = ''): RequestTrace {
  return {
    requestId,
    timestamp: new Date().toISOString(),
    userId: null,
    sessionId: null,
    workspaceId: null,
    agentId: null,
    route,
    statusCode: null,
    errorReason: null,
    tokenAgeSeconds: null,
    tokenExpiresAt: null,
  };
}

export function runWithTrace<T>(trace: RequestTrace, fn: () => T): T {
  return store.run(trace, fn);
}

export function traceOf(): RequestTrace | null {
  return store.getStore() ?? null;
}

export function patchTrace(patch: Partial<RequestTrace>): void {
  const trace = store.getStore();
  if (!trace) return;
  Object.assign(trace, patch);
}
