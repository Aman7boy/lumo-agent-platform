import { ApiError } from './errors.js';
import { assertSafeUrl } from './ssrf.js';

export interface JsonRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export interface JsonResponse {
  status: number;
  ok: boolean;
  data: any;
  text: string;
}

/** JSON request to a provider/integration endpoint. URLs are user supplied, so
 *  every request is validated against the SSRF guard first. */
export async function requestJson(url: string, options: JsonRequestOptions = {}): Promise<JsonResponse> {
  const target = await assertSafeUrl(url);
  const controller = new AbortController();
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30000, 1000), 120000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target.toString(), {
      method: options.method ?? 'GET',
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await response.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { status: response.status, ok: response.ok, data, text };
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw ApiError.upstream(`Request timed out after ${timeoutMs}ms`);
    }
    throw ApiError.upstream(`Network error: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Streaming request (SSE) for chat completions. Redirects are rejected. */
export async function openStream(url: string, options: JsonRequestOptions = {}): Promise<Response> {
  const target = await assertSafeUrl(url);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 120000, 1000), 300000);
  try {
    const response = await fetch(target.toString(), {
      method: options.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response;
  } catch (error) {
    if ((error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError') {
      throw ApiError.upstream('The provider took too long to respond');
    }
    throw ApiError.upstream(`Could not reach the provider: ${(error as Error).message}`);
  }
}

export interface BinaryResponse {
  status: number;
  ok: boolean;
  contentType: string;
  buffer: Buffer;
}

/** Binary download (audio synthesis) with the same SSRF validation. */
export async function requestBinary(url: string, options: JsonRequestOptions = {}): Promise<BinaryResponse> {
  const target = await assertSafeUrl(url);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30000, 1000), 120000);
  try {
    const response = await fetch(target.toString(), {
      method: options.method ?? 'POST',
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      ok: response.ok,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      buffer,
    };
  } catch (error) {
    if ((error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError') {
      throw ApiError.upstream('The voice provider took too long to respond');
    }
    throw ApiError.upstream(`Could not reach the voice provider: ${(error as Error).message}`);
  }
}

export async function* iterSseLines(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) yield line;
      index = buffer.indexOf('\n');
    }
  }
  if (buffer.trim()) yield buffer.trim();
}
