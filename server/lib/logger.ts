import pino from 'pino';
import { traceOf } from './request-context.js';

/**
 * Structured logging with Pino. Every line is JSON. Every line inside a
 * request carries the requestId and trace fields through the mixin. Secrets
 * are redacted. In development a short pretty form is used only when
 * LOG_PRETTY=1; production stays raw JSON for log collectors.
 */
const level = process.env.LOG_LEVEL ?? 'info';

const pinoLogger = pino({
  level,
  base: { service: 'lumo-api' },
  timestamp: true,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'authorization',
      'cookie',
      '*.password',
      '*.token',
      '*.apiKey',
      '*.secret',
    ],
    censor: '[REDACTED]',
  },
  mixin() {
    const trace = traceOf();
    if (!trace) return {};
    return {
      requestId: trace.requestId,
      userId: trace.userId,
      workspaceId: trace.workspaceId,
      agentId: trace.agentId,
    };
  },
});

/**
 * Backwards-stable shape for existing callers: logger.info(message, meta),
 * logger.warn(message, meta), logger.error(message, meta).
 * Pino's own signature is logger.info(obj, msg). This wrapper keeps every
 * current call site working and attaches the meta as the object argument.
 */
function emit(levelName: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) {
  const target = pinoLogger[levelName].bind(pinoLogger) as (obj: Record<string, unknown>, msg?: string) => void;
  if (meta && Object.keys(meta).length > 0) {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(meta)) {
      clean[key] = value instanceof Error ? { message: value.message, stack: value.stack } : value;
    }
    target(clean, message);
  } else {
    target({}, message);
  }
}

export const logger = {
  debug: (message: string, meta?: Record<string, unknown>) => emit('debug', message, meta),
  info: (message: string, meta?: Record<string, unknown>) => emit('info', message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => emit('warn', message, meta),
  error: (message: string, meta?: Record<string, unknown>) => emit('error', message, meta),
};

export { pinoLogger };
