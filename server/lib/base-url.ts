import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';

/**
 * Public base URL for links that a person copies or clicks (agent links,
 * onboarding invites, webhook URLs).
 *
 * In production `APP_URL` is the canonical origin and always wins. In local
 * development `APP_URL` falls back to http://localhost:4000, which is useless
 * inside the browser preview: the preview is served from a tunnel hostname.
 * The dev servers forward the host the browser used, so a request-scoped
 * origin is used whenever the configured URL is a loopback address.
 */

interface Store {
  origin: string;
}

const storage = new AsyncLocalStorage<Store>();

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const SAFE_HOST = /^[a-z0-9.\-:[\]]+$/i;

function hostnameOf(value: string): string {
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Origin the browser used for this request, or null when it is a loopback host. */
export function requestOrigin(headers: Record<string, any>): string | null {
  const forwardedHost = String(headers['x-forwarded-host'] ?? '').split(',')[0]!.trim();
  const host = (forwardedHost || String(headers.host ?? '')).trim().toLowerCase();
  if (!host || !SAFE_HOST.test(host)) return null;
  if (LOOPBACK_HOSTS.has(host.split(':')[0]!)) return null;
  const proto = String(headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim().toLowerCase() === 'http' ? 'http' : 'https';
  return `${proto}://${host}`;
}

/** Runs `fn` so that link builders see the origin of the current request. */
export function runWithRequestOrigin<T>(origin: string | null, fn: () => T): T {
  return origin ? storage.run({ origin }, fn) : fn();
}

export function publicBaseUrl(): string {
  const configured = config.appUrl.replace(/\/+$/, '');
  const requestBase = storage.getStore()?.origin;
  if (requestBase && LOOPBACK_HOSTS.has(hostnameOf(configured))) return requestBase;
  return configured;
}
