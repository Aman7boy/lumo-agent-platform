const ORG_STORAGE_KEY = 'nexus.currentOrg';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class ApiError extends Error {
  status: number;
  code: string;
  reason: string;
  requestId: string | null;
  details?: unknown;

  constructor(status: number, message: string, code = 'error', details?: unknown, reason?: string, requestId?: string | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason ?? code;
    this.requestId = requestId ?? null;
    this.details = details;
  }
}

export function getStoredOrgId(): string | null {
  try {
    return localStorage.getItem(ORG_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function storeOrgId(orgId: string | null) {
  try {
    if (orgId) localStorage.setItem(ORG_STORAGE_KEY, orgId);
    else localStorage.removeItem(ORG_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

/**
 * CSRF token, held in memory from the last auth response (`/api/auth/me`,
 * login or register) rather than read from `document.cookie`. The server
 * derives the expected value from the session token, so the `nexus_csrf`
 * cookie is no longer load-bearing: if the browser drops it (privacy
 * settings, preview frames), mutations keep working. `refreshCsrfCookie()`
 * re-fetches `/api/auth/me` to refill this after a `csrf_failed`.
 */
let cachedCsrfToken = '';

export function rememberCsrfToken(token: string | null | undefined): void {
  if (token) cachedCsrfToken = token;
}

export function forgetCsrfToken(): void {
  cachedCsrfToken = '';
}

export function csrfToken(): string {
  if (cachedCsrfToken) return cachedCsrfToken;
  // Legacy fallback: a tab that has not seen an auth response yet (e.g. a
  // full reload straight into a mutation) still finds the cookie.
  const match = document.cookie.split('; ').find((cookie) => cookie.startsWith('nexus_csrf='));
  return match ? decodeURIComponent(match.split('=').slice(1).join('=')) : '';
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  formData?: FormData;
}

/** Error code of a 403 response, read from a clone so the caller can still use the body. */
async function responseErrorCode(response: Response): Promise<string | null> {
  if (response.status !== 403) return null;
  try {
    return errorCode(JSON.parse(await response.clone().text()));
  } catch {
    return null;
  }
}

/** True when the server rejected a workspace id this account no longer has. */
async function isUnknownOrgResponse(response: Response): Promise<boolean> {
  return (await responseErrorCode(response)) === 'unknown_org';
}

/**
 * Whether the browser still holds the CSRF cookie this tab expects. A browser
 * can drop the cookie (privacy setting, expired session cookie in a preview
 * frame) while the session itself stays valid, which used to make every
 * mutation fail with 403 until a full reload. `/api/auth/me` re-issues the
 * cookie when it is missing, so the caller can retry once afterwards.
 */
async function refreshCsrfCookie(): Promise<void> {
  forgetCsrfToken();
  try {
    const response = await fetch('/api/auth/me', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'x-requested-with': 'csrf-refresh' },
    });
    const data = await response.json().catch(() => null);
    rememberCsrfToken((data as { csrfToken?: string | null } | null)?.csrfToken);
  } catch {
    /* offline; the retry will surface the real error */
  }
}

export async function refreshCsrfToken(): Promise<boolean> {
  const before = csrfToken();
  forgetCsrfToken();
  await refreshCsrfCookie();
  // /refresh re-reads /api/auth/me, which returns the derived token for the
  // current session cookie. If that call failed, keep the old value pattern
  // empty so the retry surfaces the real error once.
  return csrfToken() !== before || Boolean(csrfToken());
}

async function sendWithRecovery<T>(
  send: (orgId: string | null) => Promise<Response>,
  isMutation: boolean,
): Promise<Response> {
  const requestedOrg = getStoredOrgId();
  let response = await send(requestedOrg);
  if (requestedOrg && (await isUnknownOrgResponse(response))) {
    // The stored workspace was revoked or never belonged to this account: drop
    // it and retry once so the app falls back to the current workspace.
    storeOrgId(null);
    response = await send(null);
  }
  if (isMutation && (await responseErrorCode(response)) === 'csrf_failed') {
    // Only non-safe methods are sent with a CSRF token, so only they can fail this way.
    await refreshCsrfToken();
    response = await send(getStoredOrgId());
    // A second pass covers a stale token held from an earlier session (for
    // example after signing in again in the same tab), where the first
    // refresh returned a token the server then rejected as stale in flight.
    if ((await responseErrorCode(response)) === 'csrf_failed') {
      await refreshCsrfToken();
      response = await send(getStoredOrgId());
    }
  }
  return response as Response & T;
}

function errorCode(data: unknown): string | null {
  const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' ? code : null;
}

export async function api<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const body: BodyInit | undefined = options.formData
    ? options.formData
    : options.body !== undefined
      ? JSON.stringify(options.body)
      : undefined;

  // Public surfaces (agent links, widgets) must work for any visitor, even
  // when the browser also holds a workspace session. Never send workspace or
  // CSRF headers to them.
  const isPublicPath = path.startsWith('/public');
  const send = (orgId: string | null): Promise<Response> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (orgId && !isPublicPath) headers['x-org-id'] = orgId;
    if (!SAFE_METHODS.has(method) && !isPublicPath) headers['x-csrf-token'] = csrfToken();
    if (options.body !== undefined && !options.formData) headers['content-type'] = 'application/json';
    return fetch(`/api${path}`, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      signal: options.signal,
    });
  };

  const response = await sendWithRecovery<Response>(send, !SAFE_METHODS.has(method) && !isPublicPath);

  const text = await response.text();
  const parse = () => {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  const data = parse();
  if (!response.ok) {
    const error = data && typeof data === 'object' ? data.error : undefined;
    const plainText =
      typeof data === 'string' && data.trim() ? data.trim().split('\n')[0].slice(0, 300) : null;
    const fallback = plainText
      ? plainText
      : response.status >= 502 && response.status <= 504
        ? `The server is not reachable right now (${response.status}). It may be restarting. Try again in a moment.`
        : `Request failed (${response.status})`;
    throw new ApiError(
      response.status,
      error?.message ?? fallback,
      error?.code ?? 'error',
      error?.details,
      error?.reason ?? error?.code ?? 'error',
      error?.requestId ?? response.headers.get('x-request-id'),
    );
  }
  return data as T;
}

export interface SseHandler {
  onEvent: (event: Record<string, any>) => void;
  signal?: AbortSignal;
}

/** Streams an SSE chat turn, calling onEvent for every server event. */
export async function streamChat(
  path: string,
  body: unknown,
  handler: SseHandler,
  formData?: FormData,
): Promise<void> {
  const send = (orgId: string | null): Promise<Response> => {
    const headers: Record<string, string> = { 'x-csrf-token': csrfToken() };
    if (orgId) headers['x-org-id'] = orgId;
    if (!formData) headers['content-type'] = 'application/json';
    return fetch(`/api${path}`, {
      method: 'POST',
      headers,
      body: formData ?? JSON.stringify(body),
      credentials: 'same-origin',
      signal: handler.signal,
    });
  };

  const response = await sendWithRecovery<Response>(send, true);

  if (!response.ok) {
    const text = await response.text();
    let message = `Chat failed (${response.status})`;
    try {
      message = JSON.parse(text)?.error?.message ?? message;
    } catch {
      if (response.status >= 502 && response.status <= 504) {
        message = `The server is not reachable right now (${response.status}). It may be restarting. Try again in a moment.`;
      }
    }
    let code = 'error'; let reason = 'error'; let requestId: string | null = null;
    try {
      const parsed = JSON.parse(text);
      code = parsed?.error?.code ?? code;
      reason = parsed?.error?.reason ?? parsed?.error?.code ?? reason;
      requestId = parsed?.error?.requestId ?? null;
    } catch { /* keep fallback message */ }
    throw new ApiError(response.status, message, code, undefined, reason, requestId);
  }
  if (!response.body) return;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 2);
      if (frame.startsWith('data:')) {
        const payload = frame.slice(5).trim();
        try {
          handler.onEvent(JSON.parse(payload));
        } catch {
          /* ignore malformed frame */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}

export function formatDate(value?: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatDateTime(value?: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function timeAgo(value?: string | null): string {
  if (!value) return '—';
  const date = new Date(value).getTime();
  const diff = Date.now() - date;
  if (Number.isNaN(date)) return '—';
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return formatDate(value);
}

export function formatNumber(value?: number | null): string {
  if (value === null || value === undefined) return '0';
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatBytes(bytes?: number | null): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let value = bytes;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
}

export function formatMoney(cents?: number | null, currency = 'usd'): string {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency.toUpperCase() }).format((cents ?? 0) / 100);
}
