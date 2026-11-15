const ORG_STORAGE_KEY = 'nexus.currentOrg';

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

function csrfToken(): string {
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

export async function api<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const orgId = getStoredOrgId();
  if (orgId) headers['x-org-id'] = orgId;
  const method = options.method ?? 'GET';
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['x-csrf-token'] = csrfToken();

  let body: BodyInit | undefined;
  if (options.formData) {
    body = options.formData;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const response = await fetch(`/api${path}`, {
    method,
    headers,
    body,
    credentials: 'same-origin',
    signal: options.signal,
  });

  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    const error = data?.error;
    throw new ApiError(
      response.status,
      error?.message ?? `Request failed (${response.status})`,
      error?.code ?? 'error',
      error?.details,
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
  const headers: Record<string, string> = { 'x-csrf-token': csrfToken() };
  const orgId = getStoredOrgId();
  if (orgId) headers['x-org-id'] = orgId;
  if (!formData) headers['content-type'] = 'application/json';

  const response = await fetch(`/api${path}`, {
    method: 'POST',
    headers,
    body: formData ?? JSON.stringify(body),
    credentials: 'same-origin',
    signal: handler.signal,
  });

  if (!response.ok) {
    const text = await response.text();
    let message = `Chat failed (${response.status})`;
    try {
      message = JSON.parse(text)?.error?.message ?? message;
    } catch {
      /* ignore */
    }
    throw new ApiError(response.status, message);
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
