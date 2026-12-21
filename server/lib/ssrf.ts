import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';
import { ApiError } from './errors.js';

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'instance-data']);

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fe80') || normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (normalized.startsWith('::ffff:')) return isPrivateIPv4(normalized.slice(7));
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateIPv6(ip);
  return true;
}

/**
 * Validates an outbound URL for user supplied integrations: http(s) only, no
 * loopback/private/link-local targets, no metadata endpoints, and DNS answers
 * are checked so a public hostname cannot resolve into the internal network.
 */
async function validateSafeUrl(rawUrl: string, allowPrivate: boolean): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw ApiError.badRequest('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw ApiError.badRequest('Only http and https URLs are allowed');
  }
  if (url.username || url.password) {
    throw ApiError.badRequest('URLs with embedded credentials are not allowed');
  }
  const hostname = url.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw ApiError.badRequest('Requests to internal hosts are not allowed');
  }
  if (allowPrivate) {
    // Explicitly enabled for self-hosted model gateways. Cloud metadata
    // endpoints stay blocked regardless.
    return url;
  }
  if (net.isIP(hostname)) {
    if (isBlockedAddress(hostname)) throw ApiError.badRequest('Requests to private addresses are not allowed');
    return url;
  }
  let records: { address: string }[];
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw ApiError.badRequest(`Could not resolve host ${hostname}`);
  }
  if (!records.length) throw ApiError.badRequest(`Could not resolve host ${hostname}`);
  for (const record of records) {
    if (isBlockedAddress(record.address)) {
      throw ApiError.badRequest('Destination resolves to a private address and was blocked');
    }
  }
  return url;
}

/**
 * SSRF guard that always refuses loopback, private and metadata targets. It
 * ignores the SSRF_ALLOW_PRIVATE gateway bypass, so callers (browser
 * navigation) never depend on mutable global config.
 */
export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  return validateSafeUrl(rawUrl, false);
}

export async function assertSafeUrl(rawUrl: string): Promise<URL> {
  return validateSafeUrl(rawUrl, config.allowPrivateNetwork);
}

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRedirects?: number;
}

export interface SafeFetchResult {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
  finalUrl: string;
}

/** fetch() with SSRF validation on every redirect hop and a hard timeout. */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  let currentUrl = await assertSafeUrl(rawUrl);
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20000, 1000), 60000);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(currentUrl.toString(), {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const message = (error as Error).name === 'AbortError' ? 'Request timed out' : (error as Error).message;
      throw ApiError.upstream(`Outbound request failed: ${message}`);
    }
    clearTimeout(timer);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) break;
      currentUrl = await assertSafeUrl(new URL(location, currentUrl).toString());
      continue;
    }

    const body = await response.text();
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return {
      status: response.status,
      ok: response.ok,
      headers,
      body: body.length > 200_000 ? `${body.slice(0, 200_000)}…` : body,
      finalUrl: currentUrl.toString(),
    };
  }
  throw ApiError.upstream('Too many redirects');
}
