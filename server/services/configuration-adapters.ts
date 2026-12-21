import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config } from '../config.js';
import { ApiError } from '../lib/errors.js';
import { assertSafeUrl } from '../lib/ssrf.js';
import { testSmtpConnection, sendSmtpMail } from '../lib/smtp.js';
import { GOOGLE_DEFAULTS, validationIssues } from './google-workspace-config.js';

/** Internal runtime shape. Secrets and headers are decrypted only inside the server. */
export interface RuntimeProvider {
  id: string;
  orgId: string | null;
  category: string;
  name: string;
  adapter: string;
  baseUrl: string | null;
  config: Record<string, any>;
  secrets: Record<string, string>;
  headers: Record<string, string>;
  timeoutMs: number;
}

export interface AdapterResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  buffer: Buffer;
  text: string;
  data: any;
}

const DEFAULT_BASE: Record<string, Record<string, string>> = {
  stt: {
    openai: 'https://api.openai.com/v1',
    deepgram: 'https://api.deepgram.com/v1',
    google: 'https://speech.googleapis.com/v1',
    assemblyai: 'https://api.assemblyai.com/v2',
  },
  tts: {
    openai: 'https://api.openai.com/v1',
    elevenlabs: 'https://api.elevenlabs.io/v1',
    google: 'https://texttospeech.googleapis.com/v1',
    deepgram: 'https://api.deepgram.com/v1',
    cartesia: 'https://api.cartesia.ai',
  },
  embeddings: { openai_compatible: 'https://api.openai.com/v1' },
  image_understanding: {
    openai_compatible: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta',
  },
  image_generation: { openai_compatible: 'https://api.openai.com/v1' },
  email: { resend: 'https://api.resend.com' },
  whatsapp: { meta_cloud: 'https://graph.facebook.com/v21.0' },
  telegram: { bot_api: 'https://api.telegram.org' },
  vector_database: {
    pinecone: 'https://api.pinecone.io',
    weaviate: 'https://localhost:8080',
  },
  payments: {
    stripe: 'https://api.stripe.com/v1',
    paypal: 'https://api-m.sandbox.paypal.com',
  },
  monitoring: { sentry: 'https://sentry.io/api/0' },
};

export function baseUrlOf(runtime: RuntimeProvider, override?: string): string {
  const explicit = (override ?? runtime.baseUrl ?? '').trim();
  const fallback = DEFAULT_BASE[runtime.category]?.[runtime.adapter] ?? '';
  return (explicit || fallback).replace(/\/+$/, '');
}

function joinUrl(base: string, pathValue?: string | null): string {
  const part = (pathValue ?? '').trim();
  if (!part) return base;
  if (/^https?:\/\//i.test(part)) return part;
  return `${base.replace(/\/+$/, '')}/${part.replace(/^\/+/, '')}`;
}

function parseJson(text: string): any {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function rawFetch(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: any; timeoutMs?: number } = {},
): Promise<AdapterResponse> {
  const target = await assertSafeUrl(url);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 30000, 1000), 180000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target.toString(), {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      redirect: 'error',
      signal: controller.signal,
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const text = buffer.toString('utf8');
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return { status: response.status, ok: response.ok, headers, buffer, text, data: parseJson(text) };
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw new Error(`Request timed out after ${timeoutMs}ms`);
    throw new Error(`Network error: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

function urlWithQuery(url: string, params: Record<string, string>): string {
  const target = new URL(url);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') target.searchParams.set(key, value);
  }
  return target.toString();
}

/** Adds configured custom headers and the selected authentication method. */
function applyAuth(runtime: RuntimeProvider, options: { mode?: string; headerName?: string; queryName?: string; defaultMode?: string } = {}): {
  headers: Record<string, string>;
  query: Record<string, string>;
} {
  const headers: Record<string, string> = { ...runtime.headers };
  const query: Record<string, string> = {};
  const mode = options.mode || runtime.config.authMode || options.defaultMode || 'bearer';
  const apiKey = runtime.secrets.apiKey || '';
  const apiSecret = runtime.secrets.apiSecret || '';
  if (mode === 'bearer' && apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (mode === 'api_key_header' && apiKey) headers[options.headerName || runtime.config.authHeaderName || 'x-api-key'] = apiKey;
  if (mode === 'query_param' && apiKey) query[options.queryName || runtime.config.authQueryParam || 'key'] = apiKey;
  if (mode === 'basic') {
    const user = runtime.secrets.smtpUser || runtime.config.username || runtime.config.user || '';
    const password = apiSecret || runtime.secrets.password || apiKey;
    if (user || password) headers.authorization = `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
  }
  return { headers, query };
}

function failFromResponse(label: string, response: AdapterResponse): never {
  const detail = response.data?.error?.message ?? response.data?.message ?? response.data?.description ?? response.text.slice(0, 240);
  if (response.status === 401 || response.status === 403) {
    throw new Error(`${label} rejected the credentials (HTTP ${response.status}): ${detail || 'authentication failed'}`);
  }
  if (response.status === 404) {
    throw new Error(`${label} returned HTTP 404. The endpoint is reachable but the path may be wrong. Set the connection test path or base URL. ${detail ? `(${detail})` : ''}`.trim());
  }
  if (response.status === 429) throw new Error(`${label} rate-limited the test request (HTTP 429). Try again later.`);
  throw new Error(`${label} returned HTTP ${response.status}: ${detail || 'provider error'}`);
}

function requireField(runtime: RuntimeProvider, key: string, label: string, secret = false): string {
  const value = secret ? runtime.secrets[key] : runtime.config[key];
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error(`${label} is required for this configuration`);
  }
  return String(value).trim();
}

function getPath(data: any, dotPath?: string | null): any {
  if (!dotPath) return undefined;
  let current = data;
  for (const part of dotPath.split('.')) {
    if (current === null || current === undefined) return undefined;
    current = current[part];
  }
  return current;
}

/* ------------------------------- test dispatch ------------------------------ */

export async function runConnectionTest(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const category = runtime.category;
  if (category === 'stt') return testStt(runtime);
  if (category === 'tts') return testTts(runtime);
  if (category === 'ocr') return testOcr(runtime);
  if (category === 'embeddings') return testEmbeddings(runtime);
  if (category === 'storage') return testStorage(runtime);
  if (category === 'database') return testDatabase(runtime);
  if (category === 'browser_automation') return testBrowser(runtime);
  if (category === 'email') return testEmail(runtime);
  if (category === 'whatsapp' && runtime.adapter === 'meta_cloud') return testWhatsApp(runtime);
  if (category === 'telegram' && runtime.adapter === 'bot_api') return testTelegram(runtime);
  if (category === 'vector_database') return testVectorDatabase(runtime);
  if (category === 'payments' && runtime.adapter === 'stripe') return testStripe(runtime);
  if (category === 'payments' && runtime.adapter === 'paypal') return testPayPal(runtime);
  if (category === 'monitoring' && runtime.adapter === 'sentry') return testSentry(runtime);
  if (category === 'google_workspace') return testGoogleWorkspaceConfig(runtime);
  if (category === 'voice_processing' && runtime.adapter === 'builtin') return testVoiceProcessing(runtime);
  if (category === 'audio_processing' && runtime.adapter === 'builtin') return { message: 'Audio processing configuration is valid. Local format validation is available; no external service is required.' };
  return testGenericHttp(runtime);
}

async function testGoogleWorkspaceConfig(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const cfg = runtime.config ?? {};
  const clientId = String(cfg.clientId ?? '').trim();
  const clientSecret = String(runtime.secrets?.clientSecret ?? '').trim();
  const redirectUri = String(cfg.redirectUri ?? '').trim() || `${config.appUrl.replace(/\/+$/, '')}/api/integrations/oauth/callback`;
  const authorizeUrl = String(cfg.authorizeUrl ?? '').trim() || GOOGLE_DEFAULTS.authorizeUrl;
  const tokenUrl = String(cfg.tokenUrl ?? '').trim() || GOOGLE_DEFAULTS.tokenUrl;
  const apiBaseUrl = (String(cfg.apiBaseUrl ?? '').trim() || GOOGLE_DEFAULTS.apiBaseUrl).replace(/\/+$/, '');
  const sheetsApiEnabled = cfg.sheetsApiEnabled !== false;
  const driveApiEnabled = cfg.driveApiEnabled !== false;
  const rawScopes = Array.isArray(cfg.oauthScopes) ? cfg.oauthScopes : String(cfg.oauthScopes ?? '').split(/[\s,]+/).filter(Boolean);
  const scopes = rawScopes.length ? rawScopes : ['openid', 'email'];
  const issues = validationIssues({ clientId, clientSecret, redirectUri, authorizeUrl, tokenUrl, apiBaseUrl, sheetsApiEnabled, driveApiEnabled, scopes });
  if (issues.length) throw new Error(issues.map((issue) => issue.label).join('; '));
  const sheetsBase = apiBaseUrl === GOOGLE_DEFAULTS.apiBaseUrl ? GOOGLE_DEFAULTS.sheetsBaseUrl : apiBaseUrl;
  const probes: { name: string; url: string }[] = [
    { name: 'authorization endpoint', url: authorizeUrl },
    { name: 'token endpoint', url: tokenUrl },
  ];
  if (sheetsApiEnabled) probes.push({ name: 'Sheets discovery', url: `${sheetsBase}/discovery/v1/apis/sheets/v4/rest` });
  if (driveApiEnabled) probes.push({ name: 'Drive discovery', url: `${apiBaseUrl}/discovery/v1/apis/drive/v3/rest` });
  const results: Record<string, number> = {};
  for (const probe of probes) {
    const response = await rawFetch(probe.url, { method: 'GET', timeoutMs: 12000 });
    results[probe.name] = response.status;
    if (response.status >= 500) throw new Error(`${probe.name} returned HTTP ${response.status}`);
  }
  return {
    message: 'Google configuration is valid and Google OAuth and discovery endpoints are reachable. Live API access is verified per connected Google account.',
    details: { checks: results },
  };
}

function testVoiceProcessing(runtime: RuntimeProvider): { message: string; details?: Record<string, unknown> } {
  const maxMb = Number(runtime.config.maxAudioMb ?? 25);
  const maxDuration = Number(runtime.config.maxDurationSeconds ?? 300);
  if (!Number.isFinite(maxMb) || maxMb < 1 || maxMb > 25) throw new Error('Maximum audio size must be between 1 and 25 MB');
  if (!Number.isFinite(maxDuration) || maxDuration < 5 || maxDuration > 300) throw new Error('Maximum audio duration must be between 5 and 300 seconds');
  return { message: `Voice processing settings are valid: up to ${maxMb} MB and ${maxDuration}s per recording.` };
}

function applyGenericAuthHeaders(runtime: RuntimeProvider): { headers: Record<string, string>; query: Record<string, string> } {
  if (runtime.adapter === 'openai_compatible' || runtime.adapter === 'openai' || runtime.adapter === 'generic_http' || runtime.adapter === 'custom_rest') {
    return applyAuth(runtime);
  }
  if (runtime.adapter === 'anthropic') {
    const headers: Record<string, string> = {
      ...runtime.headers,
      'anthropic-version': '2023-06-01',
    };
    if (runtime.secrets.apiKey) headers['x-api-key'] = runtime.secrets.apiKey;
    return { headers, query: {} };
  }
  if (runtime.adapter === 'gemini') {
    const headers: Record<string, string> = { ...runtime.headers };
    if (runtime.secrets.apiKey) headers['x-goog-api-key'] = runtime.secrets.apiKey;
    return { headers, query: {} };
  }
  if (runtime.adapter === 'ollama') return { headers: { ...runtime.headers }, query: {} };
  return applyAuth(runtime);
}

async function testGenericHttp(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  let base = baseUrlOf(runtime);
  if (!base && runtime.config.testPath && /^https?:\/\//i.test(String(runtime.config.testPath))) {
    base = String(runtime.config.testPath);
  }
  if (!base) throw new Error('A base URL or API endpoint is required before testing');
  const { headers, query } = applyGenericAuthHeaders(runtime);
  let url: string;
  let method = String(runtime.config.testMethod || 'GET').toUpperCase();
  if (runtime.adapter === 'openai_compatible' || runtime.adapter === 'openai') url = joinUrl(base, runtime.config.testPath || '/models');
  else if (runtime.adapter === 'anthropic') url = joinUrl(base, runtime.config.testPath || '/models');
  else if (runtime.adapter === 'gemini') url = joinUrl(base, runtime.config.testPath || '/models');
  else if (runtime.adapter === 'ollama') {
    const apiBase = base.replace(/\/v1$/, '');
    url = joinUrl(apiBase, runtime.config.testPath || '/api/tags');
  } else url = joinUrl(base, runtime.config.testPath);
  url = urlWithQuery(url, query);
  if (runtime.category === 'stt' || runtime.category === 'tts') {
    // Handled by dedicated functions; this fallback is for custom_rest only.
  }
  const body = method === 'POST' ? JSON.stringify({ ping: true, test: true }) : undefined;
  const requestHeaders: Record<string, string> = { ...headers };
  if (method === 'GET' || method === 'HEAD') delete requestHeaders['content-type'];
  if (body) requestHeaders['content-type'] = 'application/json';
  const response = await rawFetch(url, { method, headers: requestHeaders, body, timeoutMs: runtime.timeoutMs });
  if (!response.ok) failFromResponse(`${runtime.name || 'Provider'} (${runtime.adapter})`, response);
  const summary =
    response.data && typeof response.data === 'object'
      ? Array.isArray(response.data)
        ? `${response.data.length} item(s) returned`
        : Object.keys(response.data).slice(0, 4).join(', ')
      : response.text.trim().slice(0, 100);
  return {
    message: `Connection succeeded: HTTP ${response.status}${summary ? ` · ${summary}` : ''}.`,
    details: { status: response.status, endpoint: url },
  };
}

/* ---------------------------------- STT ------------------------------------ */

function silentWav(seconds = 0.2, sampleRate = 16000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

function transcriptFromCustom(data: any, runtime: RuntimeProvider): string {
  const configured = getPath(data, runtime.config.responseTextPath);
  if (typeof configured === 'string') return configured;
  if (Array.isArray(configured)) {
    return configured.map((page: any) => String(page?.text ?? page?.transcript ?? '')).join('\n').trim();
  }
  return String(data?.text ?? data?.transcript ?? data?.results ?? '').trim();
}

export async function transcribeWithProvider(
  runtime: RuntimeProvider,
  audio: Buffer,
  mimeType = 'audio/wav',
  languageHint?: string,
): Promise<{ text: string; language: string; provider: string }> {
  const base = baseUrlOf(runtime);
  const language = languageHint || runtime.config.language || 'en';
  const model = String(runtime.config.modelId || '').trim();
  if (runtime.adapter === 'openai') {
    if (!base) throw new Error('Base URL is required');
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), 'audio.wav');
    form.append('model', model);
    if (language && language !== 'auto') form.append('language', language);
    form.append('response_format', 'json');
    const response = await rawFetch(joinUrl(base, '/audio/transcriptions'), {
      method: 'POST',
      headers: { ...runtime.headers, ...(runtime.secrets.apiKey ? { authorization: `Bearer ${runtime.secrets.apiKey}` } : {}) },
      body: form,
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok) failFromResponse('STT provider', response);
    return { text: String(response.data?.text ?? '').trim(), language, provider: `configured:${runtime.id}` };
  }
  if (runtime.adapter === 'deepgram') {
    if (!base) throw new Error('Base URL is required');
    const url = urlWithQuery(joinUrl(base, '/listen'), {
      model: model || 'nova-2',
      smart_format: 'true',
      language,
    });
    const response = await rawFetch(url, {
      method: 'POST',
      headers: { 'content-type': mimeType, ...runtime.headers, authorization: `Token ${runtime.secrets.apiKey || ''}` },
      body: new Uint8Array(audio),
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok) failFromResponse('Deepgram STT', response);
    const alternative = response.data?.results?.channels?.[0]?.alternatives?.[0];
    return {
      text: String(alternative?.transcript ?? '').trim(),
      language: response.data?.results?.channels?.[0]?.detected_language ?? language,
      provider: `configured:${runtime.id}`,
    };
  }
  if (runtime.adapter === 'google') {
    if (!base) throw new Error('Base URL is required');
    const url = urlWithQuery(joinUrl(base, '/speech:recognize'), { key: runtime.secrets.apiKey || '' });
    const response = await rawFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...runtime.headers },
      body: JSON.stringify({
        config: {
          encoding: 'LINEAR16',
          sampleRateHertz: 16000,
          languageCode: String(runtime.config.language || languageHint || 'en-US'),
          model: model || undefined,
        },
        audio: { content: audio.toString('base64') },
      }),
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok) failFromResponse('Google STT', response);
    const first = response.data?.results?.[0];
    return {
      text: String(first?.alternatives?.[0]?.transcript ?? '').trim(),
      language: first?.languageCode ?? language,
      provider: `configured:${runtime.id}`,
    };
  }
  if (runtime.adapter === 'assemblyai') {
    const apiBase = base || 'https://api.assemblyai.com/v2';
    const upload = await rawFetch(joinUrl(apiBase, '/upload'), {
      method: 'POST',
      headers: { ...runtime.headers, authorization: runtime.secrets.apiKey || '', 'content-type': 'application/octet-stream' },
      body: new Uint8Array(audio),
      timeoutMs: runtime.timeoutMs,
    });
    if (!upload.ok) failFromResponse('AssemblyAI upload', upload);
    const uploadUrl = upload.data?.upload_url;
    if (!uploadUrl) throw new Error('AssemblyAI upload returned no upload_url');
    const created = await rawFetch(joinUrl(apiBase, '/transcript'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...runtime.headers, authorization: runtime.secrets.apiKey || '' },
      body: JSON.stringify({ audio_url: uploadUrl, language_code: String(runtime.config.language || languageHint || 'en'), speech_model: model || undefined }),
      timeoutMs: runtime.timeoutMs,
    });
    if (!created.ok) failFromResponse('AssemblyAI transcript', created);
    const id = created.data?.id;
    if (!id) throw new Error('AssemblyAI returned no transcript id');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 1000 : 1500));
      const poll = await rawFetch(joinUrl(apiBase, `/transcript/${encodeURIComponent(id)}`), {
        headers: { ...runtime.headers, authorization: runtime.secrets.apiKey || '' },
        timeoutMs: runtime.timeoutMs,
      });
      if (!poll.ok) failFromResponse('AssemblyAI poll', poll);
      if (poll.data?.status === 'completed') {
        return { text: String(poll.data?.text ?? '').trim(), language: poll.data?.language_code ?? language, provider: `configured:${runtime.id}` };
      }
      if (poll.data?.status === 'error') throw new Error(`AssemblyAI transcription failed: ${poll.data?.error ?? 'unknown error'}`);
    }
    throw new Error('AssemblyAI transcription did not finish in time');
  }
  if (runtime.adapter === 'custom_rest') {
    if (!base) throw new Error('Base URL is required for a custom STT provider');
    const format = String(runtime.config.requestFormat || 'multipart');
    let body: any;
    const headers: Record<string, string> = { ...applyAuth(runtime).headers };
    let url = joinUrl(baseUrlOf(runtime), runtime.config.path || '');
    if (format === 'json_base64') {
      url = urlWithQuery(url, applyAuth(runtime).query);
      headers['content-type'] = 'application/json';
      body = JSON.stringify({
        audio: audio.toString('base64'),
        mimeType,
        model: model || undefined,
        language,
        ...(runtime.config.params ?? {}),
      });
    } else if (format === 'binary') {
      url = urlWithQuery(url, applyAuth(runtime).query);
      headers['content-type'] = mimeType;
      body = new Uint8Array(audio);
    } else {
      url = urlWithQuery(url, applyAuth(runtime).query);
      const form = new FormData();
      form.append(String(runtime.config.audioField || 'file'), new Blob([new Uint8Array(audio)], { type: mimeType }), 'audio.wav');
      if (model) form.append('model', model);
      if (language && language !== 'auto') form.append('language', language);
      body = form;
    }
    const response = await rawFetch(url, { method: 'POST', headers, body, timeoutMs: runtime.timeoutMs });
    if (!response.ok) failFromResponse('Custom STT provider', response);
    const text = transcriptFromCustom(response.data, runtime);
    const detected = response.data?.language ?? language;
    return { text, language: String(detected), provider: `configured:${runtime.id}` };
  }
  throw new Error(`Unsupported STT adapter: ${runtime.adapter}`);
}

async function testStt(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  requireField(runtime, 'modelId', 'Model ID');
  const audio = silentWav(0.2);
  const result = await transcribeWithProvider(runtime, audio, 'audio/wav', runtime.config.language || 'en');
  return {
    message: `STT connection succeeded. The provider accepted a 0.2s test clip and returned ${result.text.length} character(s). This test may count as a small billable request.`,
    details: { transcriptLength: result.text.length, provider: result.provider, billable: true },
  };
}

/* ---------------------------------- TTS ------------------------------------ */

export async function synthesizeWithProvider(
  runtime: RuntimeProvider,
  text: string,
  overrides: Record<string, any> = {},
): Promise<{ buffer: Buffer; contentType: string; provider: string }> {
  const base = baseUrlOf(runtime);
  const model = String(overrides.modelId || runtime.config.modelId || '').trim();
  const voiceId = String(overrides.voiceId || runtime.config.voiceId || '').trim();
  const language = String(overrides.language || runtime.config.language || 'en');
  const outputFormat = String(overrides.outputFormat || runtime.config.outputFormat || 'mp3');
  const speed = Number(overrides.speed ?? runtime.config.speed ?? 1);
  if (!voiceId) throw new Error('Voice ID is required');
  const audioType = outputFormat === 'wav' ? 'audio/wav' : outputFormat === 'ogg' || outputFormat === 'opus' ? 'audio/ogg' : 'audio/mpeg';
  const check = (response: AdapterResponse, label: string) => {
    if (!response.ok) failFromResponse(label, response);
    if (!response.buffer.length) throw new Error(`${label} returned empty audio`);
    return { buffer: response.buffer, contentType: response.headers['content-type']?.split(';')[0] || audioType, provider: `configured:${runtime.id}` };
  };
  if (runtime.adapter === 'openai') {
    if (!base) throw new Error('Base URL is required');
    const response = await rawFetch(joinUrl(base, '/audio/speech'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...runtime.headers, ...(runtime.secrets.apiKey ? { authorization: `Bearer ${runtime.secrets.apiKey}` } : {}) },
      body: JSON.stringify({ model, voice: voiceId, input: text, response_format: outputFormat, speed }),
      timeoutMs: runtime.timeoutMs,
    });
    return check(response, 'OpenAI TTS');
  }
  if (runtime.adapter === 'elevenlabs') {
    const apiBase = base || 'https://api.elevenlabs.io/v1';
    const response = await rawFetch(joinUrl(apiBase, `/text-to-speech/${encodeURIComponent(voiceId)}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: audioType, ...runtime.headers, 'xi-api-key': runtime.secrets.apiKey || '' },
      body: JSON.stringify({ text, model_id: model, voice_settings: { stability: 0.5, similarity_boost: 0.75, speed } }),
      timeoutMs: runtime.timeoutMs,
    });
    return check(response, 'ElevenLabs');
  }
  if (runtime.adapter === 'deepgram') {
    const apiBase = base || 'https://api.deepgram.com/v1';
    const url = urlWithQuery(joinUrl(apiBase, '/speak'), { model: voiceId, encoding: outputFormat === 'wav' ? 'linear16' : outputFormat });
    const response = await rawFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...runtime.headers, authorization: `Token ${runtime.secrets.apiKey || ''}` },
      body: JSON.stringify({ text }),
      timeoutMs: runtime.timeoutMs,
    });
    return check(response, 'Deepgram TTS');
  }
  if (runtime.adapter === 'cartesia') {
    const apiBase = base || 'https://api.cartesia.ai';
    const response = await rawFetch(joinUrl(apiBase, '/tts/bytes'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cartesia-version': '2024-06-10', ...runtime.headers, 'x-api-key': runtime.secrets.apiKey || '' },
      body: JSON.stringify({ model_id: model, transcript: text, voice: { mode: 'id', id: voiceId }, language, output_format: { container: outputFormat === 'wav' ? 'wav' : 'mp3', bit_rate: 128000, sample_rate: Number(runtime.config.sampleRate || 44100) } }),
      timeoutMs: runtime.timeoutMs,
    });
    return check(response, 'Cartesia');
  }
  if (runtime.adapter === 'google') {
    const apiBase = base || 'https://texttospeech.googleapis.com/v1';
    const url = urlWithQuery(joinUrl(apiBase, '/text:synthesize'), { key: runtime.secrets.apiKey || '' });
    const response = await rawFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...runtime.headers },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: language, name: voiceId },
        audioConfig: { audioEncoding: outputFormat === 'wav' ? 'LINEAR16' : 'MP3', speakingRate: speed },
      }),
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok) failFromResponse('Google TTS', response);
    const audio = response.data?.audioContent;
    if (!audio) throw new Error('Google TTS returned no audio');
    const buffer = Buffer.from(audio, 'base64');
    if (!buffer.length) throw new Error('Google TTS returned empty audio');
    return { buffer, contentType: audioType, provider: `configured:${runtime.id}` };
  }
  if (runtime.adapter === 'custom_rest') {
    if (!base) throw new Error('Base URL is required for a custom TTS provider');
    const auth = applyAuth(runtime);
    const url = urlWithQuery(joinUrl(base, runtime.config.path || ''), auth.query);
    const requestFormat = String(runtime.config.requestFormat || 'json');
    const body =
      requestFormat === 'openai'
        ? { model, voice: voiceId, input: text, response_format: outputFormat, speed }
        : { ...(runtime.config.params ?? {}), text, input: text, voice_id: voiceId, voice: voiceId, model_id: model, model, language, output_format: outputFormat, speed };
    const response = await rawFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth.headers },
      body: JSON.stringify(body),
      timeoutMs: runtime.timeoutMs,
    });
    return check(response, 'Custom TTS provider');
  }
  throw new Error(`Unsupported TTS adapter: ${runtime.adapter}`);
}

async function testTts(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  requireField(runtime, 'modelId', 'Model ID');
  requireField(runtime, 'voiceId', 'Voice ID');
  const audio = await synthesizeWithProvider(runtime, 'Connection test.');
  return {
    message: `TTS connection succeeded. Synthesised ${audio.buffer.length} bytes (${audio.contentType}). This test may count as a small billable request.`,
    details: { bytes: audio.buffer.length, contentType: audio.contentType, provider: audio.provider, billable: true },
  };
}

/* ---------------------------------- OCR ------------------------------------ */

// 1x1 transparent PNG. Small enough for any provider and confirms request format.
const TEST_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lZ0C7wAAAABJRU5ErkJggg==',
  'base64',
);

export async function recognizeWithProvider(
  runtime: RuntimeProvider,
  input: { buffer: Buffer; mimeType: string; filename: string; languages?: string[] },
): Promise<{ pages: { pageNumber: number; text: string; confidence?: number | null }[]; text: string; provider: string }> {
  const base = baseUrlOf(runtime);
  if (runtime.adapter === 'tesseract') {
    const { installedLanguages } = await import('./ocr/providers/tesseract.js');
    const installed = installedLanguages();
    if (!installed.length) throw new Error('No Tesseract language model is installed on this server');
    throw new Error(`Use the local Tesseract engine directly (installed languages: ${installed.join(', ')}). Configured OCR providers must use an HTTP endpoint.`);
  }
  if (runtime.adapter !== 'http' && runtime.adapter !== 'custom_rest') throw new Error(`Unsupported OCR adapter: ${runtime.adapter}`);
  if (!base) throw new Error('Base URL is required for an external OCR provider');
  const languages = input.languages?.length ? input.languages : Array.isArray(runtime.config.languages) ? runtime.config.languages : ['eng'];
  const requestFormat = runtime.adapter === 'http' ? 'json_base64' : String(runtime.config.requestFormat || 'json_base64');
  const auth = runtime.adapter === 'http' ? applyAuth(runtime, { defaultMode: 'bearer' }) : applyAuth(runtime);
  let url = base;
  if (runtime.adapter === 'custom_rest' && runtime.config.path) url = joinUrl(base, String(runtime.config.path));
  url = urlWithQuery(url, auth.query);
  let body: any;
  const headers: Record<string, string> = { ...auth.headers };
  if (requestFormat === 'multipart') {
    const form = new FormData();
    form.append(String(runtime.config.fileField || 'file'), new Blob([new Uint8Array(input.buffer)], { type: input.mimeType }), input.filename);
    form.append('languages', languages.join(','));
    if (runtime.config.modelId) form.append('model', String(runtime.config.modelId));
    body = form;
  } else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify({
      filename: input.filename,
      mimeType: input.mimeType,
      languages,
      content: input.buffer.toString('base64'),
      model: runtime.config.modelId || undefined,
      ...(runtime.config.params ?? {}),
    });
  }
  if (runtime.adapter === 'http' && runtime.secrets.apiKey && !headers.authorization && !headers['x-api-key']) {
    headers.authorization = `Bearer ${runtime.secrets.apiKey}`;
  }
  const response = await rawFetch(url, { method: 'POST', headers, body, timeoutMs: runtime.timeoutMs });
  if (!response.ok) failFromResponse('OCR provider', response);
  const data: any = response.data ?? {};
  const configured = getPath(data, runtime.config.responseTextPath);
  let pages: { pageNumber: number; text: string; confidence?: number | null }[] = [];
  const rawPages = Array.isArray(configured) ? configured : Array.isArray(data.pages) ? data.pages : [];
  if (rawPages.length) {
    pages = rawPages.map((page: any, index: number) => ({
      pageNumber: Number(page.pageNumber ?? index + 1),
      text: String(page.text ?? page.content ?? ''),
      confidence: typeof page.confidence === 'number' ? page.confidence : null,
    }));
  } else {
    const text = typeof configured === 'string' ? configured : String(data.text ?? data.result ?? data.content ?? '');
    pages = [{ pageNumber: 1, text, confidence: null }];
  }
  return { pages, text: pages.map((page) => page.text).join('\n').trim(), provider: `configured:${runtime.id}` };
}

async function testOcr(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  if (runtime.adapter === 'tesseract') {
    const { installedLanguages } = await import('./ocr/providers/tesseract.js');
    const installed = installedLanguages();
    if (!installed.length) throw new Error('No Tesseract language model is installed on this server. The local engine cannot run OCR yet.');
    return { message: `Local Tesseract engine is ready with installed models: ${installed.join(', ')}.`, details: { languages: installed, external: false } };
  }
  const result = await recognizeWithProvider(runtime, { buffer: TEST_PNG, mimeType: 'image/png', filename: 'lumo-connection-test.png', languages: ['eng'] });
  return {
    message: `OCR connection succeeded. The endpoint accepted a 1x1 test image (HTTP 200) and returned ${result.pages.length} page(s) with ${result.text.length} character(s).`,
    details: { pages: result.pages.length, chars: result.text.length, external: true },
  };
}

/* ------------------------------- Embeddings -------------------------------- */

export async function embedWithProvider(runtime: RuntimeProvider, texts: string[]): Promise<{ vectors: number[][]; tokens: number }> {
  const base = baseUrlOf(runtime);
  if (!base) throw new Error('Base URL is required for an embedding provider');
  const model = requireField(runtime, 'modelId', 'Model ID');
  const auth = applyAuth(runtime);
  const pathValue = runtime.adapter === 'custom_rest' ? runtime.config.path : '/embeddings';
  const url = urlWithQuery(joinUrl(base, pathValue || '/embeddings'), auth.query);
  const format = String(runtime.config.requestFormat || 'openai_embeddings');
  const body = format === 'json' ? { input: texts, model, ...(runtime.config.params ?? {}) } : { input: texts, model, ...(runtime.config.dimensions ? { dimensions: Number(runtime.config.dimensions) } : {}) };
  const response = await rawFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth.headers },
    body: JSON.stringify(body),
    timeoutMs: runtime.timeoutMs,
  });
  if (!response.ok) failFromResponse('Embedding provider', response);
  const items = response.data?.data ?? response.data?.embeddings;
  if (!Array.isArray(items) || items.length !== texts.length) throw new Error('Embedding provider returned an unexpected payload');
  const vectors = items.map((item: any) => {
    const vector = Array.isArray(item) ? item : item?.embedding ?? item?.vector;
    if (!Array.isArray(vector) || !vector.length || vector.some((value: any) => typeof value !== 'number')) {
      throw new Error('Embedding provider returned an invalid vector');
    }
    return vector as number[];
  });
  return { vectors, tokens: Number(response.data?.usage?.prompt_tokens ?? response.data?.usage?.total_tokens ?? texts.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0)) };
}

async function testEmbeddings(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const result = await embedWithProvider(runtime, ['connection test']);
  const dimension = result.vectors[0]?.length ?? 0;
  return {
    message: `Embedding connection succeeded. Returned one vector with ${dimension} dimensions. This test may count as a small billable request.`,
    details: { dimensions: dimension, billable: true },
  };
}

/* --------------------------------- Storage --------------------------------- */

async function testStorage(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const key = `_lumo-config-test/${runtime.id}-${crypto.randomUUID()}.txt`;
  const payload = Buffer.from('lumo connection test');
  if (runtime.adapter === 'local_disk') {
    const root = path.resolve(config.dataDir);
    const configured = String(runtime.config.localPath || 'uploads').trim();
    const target = path.resolve(root, configured);
    if (!target.startsWith(root)) throw new Error('Local storage folder must stay inside the Lumo data folder');
    const file = path.join(target, `${crypto.randomUUID()}.txt`);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(file, payload);
    const read = await fs.readFile(file);
    await fs.rm(file, { force: true });
    if (!read.equals(payload)) throw new Error('Local storage round-trip check failed');
    return { message: `Local disk storage is writable at ${path.relative(root, target) || '.'}. Wrote, read and deleted a test file.`, details: { driver: 'local_disk' } };
  }
  if (runtime.adapter === 's3') {
    const { S3Storage } = await import('../lib/storage.js').catch(() => ({ S3Storage: null as any }));
    if (!S3Storage) throw new Error('S3 storage driver is not available');
    const driver = new S3Storage(
      requireField(runtime, 'bucket', 'Bucket'),
      String(runtime.config.region || 'us-east-1'),
      String(runtime.config.endpoint || '').replace(/\/+$/, ''),
      requireField(runtime, 'accessKeyId', 'Access key ID'),
      requireField(runtime, 'secretAccessKey', 'Secret access key', true),
      runtime.config.forcePathStyle !== false,
    );
    await driver.put(key, payload, 'text/plain');
    const read = await driver.get(key);
    await driver.delete(key).catch(() => {});
    if (!read.equals(payload)) throw new Error('S3 storage round-trip check failed');
    return { message: `S3 storage succeeded: uploaded, downloaded and deleted a test object in ${runtime.config.bucket}.`, details: { driver: 's3', bucket: runtime.config.bucket } };
  }
  return testGenericHttp(runtime);
}

/* -------------------------------- Database --------------------------------- */

async function testDatabase(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  if (runtime.adapter !== 'postgresql') return testGenericHttp(runtime);
  const connectionUrl = requireField(runtime, 'connectionUrl', 'Connection URL', true);
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl);
  } catch {
    throw new Error('Connection URL is not valid');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') throw new Error('Only postgres:// and postgresql:// URLs are supported');
  // Reuse the SSRF safety checks for the database host (blocks private/metadata targets unless explicitly allowed).
  const probeUrl = `https://${parsed.hostname}:${parsed.port || 5432}`;
  await assertSafeUrl(probeUrl);
  const pg = (await import('pg')).default;
  const sslMode = String(runtime.config.sslMode || 'require');
  const client = new pg.Client({
    connectionString: connectionUrl,
    connectionTimeoutMillis: 8000,
    ssl: sslMode === 'disable' ? false : { rejectUnauthorized: sslMode === 'verify-full' },
    application_name: 'lumo-configuration-test',
  });
  try {
    await client.connect();
    const result = await client.query('SELECT current_database() AS database, version() AS version');
    const row = result.rows[0] ?? {};
    return {
      message: `Database connection succeeded: ${row.database ?? 'unknown database'}.`,
      details: { database: row.database ?? null, version: String(row.version ?? '').split(' ').slice(0, 2).join(' ') },
    };
  } catch (error) {
    throw new Error(`Database connection failed: ${(error as Error).message}`);
  } finally {
    await client.end().catch(() => {});
  }
}

/* --------------------------------- Browser --------------------------------- */

async function testBrowser(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  if (runtime.adapter === 'playwright_worker') {
    const rawWorkerUrl = requireField(runtime, 'workerUrl', 'Browser worker URL');
    const token = String(runtime.secrets.workerToken || config.browser.workerToken || '').trim();
    if (!token) throw new Error('Browser worker token is required (BROWSER_WORKER_TOKEN)');
    const target = await assertSafeUrl(rawWorkerUrl);
    const base = target.toString().endsWith('/') ? target.toString() : `${target.toString()}/`;
    const healthUrl = new URL('v1/health', base).toString();
    let response: any;
    try {
      response = await fetch(healthUrl, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(Math.min(Math.max(runtime.timeoutMs, 5000), 30000)),
      });
    } catch (error) {
      throw new Error(`Browser worker test failed: ${(error as Error).message.split('\n')[0]}`);
    }
    if (!response.ok) throw new Error(`Browser worker test failed: worker returned HTTP ${response.status}`);
    const data: any = await response.json().catch(() => ({}));
    const activeEngine = data?.activeEngine ?? (Array.isArray(data?.engines) ? data.engines.find((entry: any) => entry?.available)?.engine : null);
    if (data?.status !== 'available' || !activeEngine) {
      throw new Error(`Browser worker is reachable but reports no available browser engine (status: ${data?.status ?? 'unknown'})`);
    }
    return {
      message: `Browser worker responded: ${activeEngine}${data.activeVersion ? ` ${data.activeVersion}` : ''} is available.`,
      details: {
        adapter: 'playwright_worker',
        engines: Array.isArray(data?.engines) ? data.engines : [],
        activeRuns: typeof data?.activeRuns === 'number' ? data.activeRuns : null,
      },
    };
  }
  const requireFn = createRequire(import.meta.url);
  const playwright = requireFn('playwright');
  const headless = runtime.config.headless !== false;
  const launchOptions: Record<string, unknown> = { headless, args: ['--no-sandbox', '--disable-dev-shm-usage'], timeout: 30000 };
  if (runtime.config.executablePath) launchOptions.executablePath = String(runtime.config.executablePath);
  let browser: any;
  try {
    if (runtime.adapter === 'playwright_cdp') {
      const url = requireField(runtime, 'remoteCdpUrl', 'Remote CDP URL');
      await assertSafeUrl(url);
      browser = await playwright.chromium.connectOverCDP(url, { timeout: 20000 });
    } else {
      const engine = String(runtime.config.engine || 'chromium');
      const type = playwright[engine];
      if (!type) throw new Error(`Playwright has no ${engine} engine`);
      browser = await type.launch(launchOptions);
    }
    const context = browser.contexts?.()?.[0] ?? (await browser.newContext());
    const page = await context.newPage();
    await page.setContent('<title>lumo-browser-test</title><p>ok</p>', { timeout: 15000 });
    const title = await page.title();
    await page.close().catch(() => {});
    if (title !== 'lumo-browser-test') throw new Error('Browser opened a page but the test title did not match');
    return { message: `Browser connection succeeded: ${runtime.adapter === 'playwright_cdp' ? 'connected over CDP' : `${runtime.config.engine || 'chromium'} launched`} and rendered a test page.` };
  } catch (error) {
    throw new Error(`Browser test failed: ${(error as Error).message.split('\n')[0]}`);
  } finally {
    await browser?.close?.().catch(() => {});
  }
}

/* ---------------------------------- Email ---------------------------------- */

function emailFrom(runtime: RuntimeProvider): string {
  const address = String(runtime.config.fromAddress || '').trim();
  if (!address) throw new Error('From address is required');
  const name = String(runtime.config.fromName || '').trim();
  return name ? `${name} <${address}>` : address;
}

async function testEmail(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  if (runtime.adapter === 'smtp') {
    const host = requireField(runtime, 'smtpHost', 'SMTP host');
    const port = Number(requireField(runtime, 'smtpPort', 'SMTP port'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP port is invalid');
    // Block metadata/localhost unless explicitly allowed for self-hosted mail servers.
    await assertSafeUrl(`https://${host}:${port}`);
    const message = await testSmtpConnection({
      host,
      port,
      secure: runtime.config.smtpSecure === true,
      user: runtime.config.smtpUser ? String(runtime.config.smtpUser) : undefined,
      password: runtime.secrets.smtpPassword || runtime.secrets.apiKey || undefined,
      fromAddress: String(runtime.config.fromAddress || ''),
    });
    return { message };
  }
  if (runtime.adapter === 'resend') {
    const base = baseUrlOf(runtime) || 'https://api.resend.com';
    const key = requireField(runtime, 'apiKey', 'API key', true);
    const response = await rawFetch(joinUrl(base, runtime.config.testPath || '/domains'), {
      headers: { ...runtime.headers, authorization: `Bearer ${key}` },
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok) failFromResponse('Resend', response);
    return { message: 'Resend connection succeeded. The API key was accepted by the domains endpoint.' };
  }
  return testGenericHttp(runtime);
}

export async function sendConfiguredEmail(
  runtime: RuntimeProvider,
  message: { to: string; subject: string; html: string },
): Promise<{ status: 'sent' | 'error'; data?: any; reason?: string }> {
  try {
    const from = emailFrom(runtime);
    if (runtime.adapter === 'smtp') {
      await assertSafeUrl(`https://${requireField(runtime, 'smtpHost', 'SMTP host')}:${Number(runtime.config.smtpPort || 587)}`);
      const result = await sendSmtpMail(
        {
          host: requireField(runtime, 'smtpHost', 'SMTP host'),
          port: Number(runtime.config.smtpPort || 587),
          secure: runtime.config.smtpSecure === true,
          user: runtime.config.smtpUser ? String(runtime.config.smtpUser) : undefined,
          password: runtime.secrets.smtpPassword || runtime.secrets.apiKey || undefined,
          fromAddress: String(runtime.config.fromAddress || ''),
          fromName: runtime.config.fromName ? String(runtime.config.fromName) : undefined,
        },
        message,
      );
      return { status: 'sent', data: result };
    }
    if (runtime.adapter === 'resend' || runtime.adapter === 'custom_rest' || runtime.adapter === 'generic_http') {
      const base = baseUrlOf(runtime);
      if (!base) throw new Error('Base URL is required');
      const auth = applyAuth(runtime, { defaultMode: runtime.adapter === 'resend' ? 'bearer' : 'bearer' });
      const url = urlWithQuery(joinUrl(base, runtime.adapter === 'resend' ? '/emails' : runtime.config.path || ''), auth.query);
      const response = await rawFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...auth.headers },
        body: JSON.stringify({ from, to: [message.to], to_address: message.to, subject: message.subject, html: message.html, text: message.html.replace(/<[^>]+>/g, ' ') }),
        timeoutMs: runtime.timeoutMs,
      });
      if (!response.ok) {
        const detail = response.data?.message ?? response.data?.error?.message ?? response.text.slice(0, 200);
        return { status: 'error', reason: `Email provider returned HTTP ${response.status}: ${detail}` };
      }
      return { status: 'sent', data: response.data };
    }
    return { status: 'error', reason: `Unsupported email adapter: ${runtime.adapter}` };
  } catch (error) {
    return { status: 'error', reason: (error as Error).message };
  }
}

/* --------------------- Messaging & specialised providers ------------------- */

export interface WhatsAppRuntimeCredentials {
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
  appSecret: string;
  verifyToken: string;
  baseUrl: string;
}

/** Credentials for the WhatsApp runtime, decrypted only inside the server. */
export function whatsAppCredentialsFromRuntime(runtime: RuntimeProvider): WhatsAppRuntimeCredentials {
  return {
    phoneNumberId: String(runtime.config.phoneNumberId || '').trim(),
    wabaId: runtime.config.wabaId ? String(runtime.config.wabaId) : null,
    accessToken: runtime.secrets.accessToken || '',
    appSecret: runtime.secrets.appSecret || '',
    verifyToken: runtime.secrets.verifyToken || '',
    baseUrl: baseUrlOf(runtime) || 'https://graph.facebook.com/v21.0',
  };
}

/** Real verification against the WhatsApp Cloud API. Shared by the test and runtime use. */
export async function verifyWhatsAppWithProvider(runtime: RuntimeProvider): Promise<{
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
}> {
  const credentials = whatsAppCredentialsFromRuntime(runtime);
  if (!credentials.phoneNumberId) throw new Error('Phone number ID is required for this configuration');
  if (!credentials.accessToken) throw new Error('Access token is required for this configuration');
  const url = urlWithQuery(joinUrl(credentials.baseUrl, encodeURIComponent(credentials.phoneNumberId)), {
    fields: 'display_phone_number,verified_name,quality_rating',
  });
  const response = await rawFetch(url, {
    headers: { ...runtime.headers, authorization: `Bearer ${credentials.accessToken}` },
    timeoutMs: runtime.timeoutMs,
  });
  if (!response.ok) failFromResponse('WhatsApp Cloud API', response);
  return {
    displayPhoneNumber: response.data?.display_phone_number ?? null,
    verifiedName: response.data?.verified_name ?? null,
    qualityRating: response.data?.quality_rating ?? null,
  };
}

/** Sends a WhatsApp text message through the configured provider. Never reports success without a provider message id or 2xx. */
export async function sendWhatsAppWithProvider(
  runtime: RuntimeProvider,
  to: string,
  text: string,
): Promise<{ ok: boolean; providerMessageId?: string | null; error?: string }> {
  try {
    const credentials = whatsAppCredentialsFromRuntime(runtime);
    let url: string;
    let headers: Record<string, string>;
    if (runtime.adapter === 'custom_rest') {
      const auth = applyAuth(runtime);
      url = urlWithQuery(joinUrl(credentials.baseUrl, runtime.config.path || ''), auth.query);
      headers = { 'content-type': 'application/json', ...auth.headers };
    } else {
      if (!credentials.phoneNumberId || !credentials.accessToken) {
        return { ok: false, error: 'WhatsApp phone number ID or access token is missing' };
      }
      url = joinUrl(credentials.baseUrl, `${encodeURIComponent(credentials.phoneNumberId)}/messages`);
      headers = { 'content-type': 'application/json', ...runtime.headers, authorization: `Bearer ${credentials.accessToken}` };
    }
    const response = await rawFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body: text.slice(0, 4096) },
      }),
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok) {
      const detail = response.data?.error?.message ?? response.data?.message ?? `HTTP ${response.status}`;
      return { ok: false, error: `WhatsApp refused the message: ${detail}` };
    }
    // A JSON response without a message id is only accepted when the provider explicitly returned ok=true.
    const messageId = response.data?.messages?.[0]?.id ?? response.data?.providerMessageId ?? response.data?.id ?? null;
    if (!messageId && response.data && response.data.ok !== true) {
      return { ok: false, error: 'WhatsApp provider returned no message id' };
    }
    return { ok: true, providerMessageId: messageId };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

async function testWhatsApp(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const verified = await verifyWhatsAppWithProvider(runtime);
  const phoneId = String(runtime.config.phoneNumberId || '');
  return {
    message: `WhatsApp credentials verified for ${verified.verifiedName ?? 'the phone number'} (${verified.displayPhoneNumber ?? phoneId}).`,
    details: { verifiedName: verified.verifiedName, phone: verified.displayPhoneNumber },
  };
}

/** Bot token and API base for the Telegram runtime. */
export function telegramTokenFromRuntime(runtime: RuntimeProvider): string {
  return String(runtime.secrets.botToken || '').trim();
}

export function telegramBaseUrlFromRuntime(runtime: RuntimeProvider): string {
  return (baseUrlOf(runtime) || 'https://api.telegram.org').replace(/\/+$/, '');
}

/** Real getMe check shared by the connection test and runtime channel setup. */
export async function verifyTelegramWithProvider(runtime: RuntimeProvider): Promise<{
  id: number | null;
  username: string | null;
  firstName: string | null;
}> {
  const token = requireField(runtime, 'botToken', 'Bot token', true);
  const base = telegramBaseUrlFromRuntime(runtime);
  const response = await rawFetch(joinUrl(base, `/bot${token}/getMe`), { headers: { ...runtime.headers }, timeoutMs: runtime.timeoutMs });
  if (!response.ok) failFromResponse('Telegram Bot API', response);
  if (response.data?.ok !== true) throw new Error(`Telegram Bot API rejected the token: ${response.data?.description ?? 'not ok'}`);
  const bot = response.data?.result ?? {};
  return {
    id: bot.id !== undefined && bot.id !== null ? Number(bot.id) : null,
    username: bot.username ?? null,
    firstName: bot.first_name ?? null,
  };
}

/** Sends a Telegram message through the configured provider and returns the real result. */
export async function sendTelegramWithProvider(
  runtime: RuntimeProvider,
  chatId: string,
  text: string,
): Promise<{ ok: boolean; providerMessageId?: string | null; error?: string }> {
  try {
    const token = telegramTokenFromRuntime(runtime);
    if (!token) return { ok: false, error: 'Telegram bot token is missing' };
    const base = telegramBaseUrlFromRuntime(runtime);
    const response = await rawFetch(joinUrl(base, `/bot${token}/sendMessage`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...runtime.headers },
      body: JSON.stringify({ chat_id: String(chatId), text: text.slice(0, 4000) }),
      timeoutMs: runtime.timeoutMs,
    });
    if (!response.ok || response.data?.ok === false) {
      return { ok: false, error: response.data?.description ?? `Telegram returned HTTP ${response.status}` };
    }
    return { ok: true, providerMessageId: String(response.data?.result?.message_id ?? '') || null };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

async function testTelegram(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const bot = await verifyTelegramWithProvider(runtime);
  return { message: `Telegram bot verified: @${bot.username ?? 'unknown'} (${bot.firstName ?? 'bot'}).`, details: { username: bot.username } };
}

/* --------------------------- Audio processing ------------------------------ */

/**
 * Sends audio to a configured custom audio processor and returns the processed audio.
 * Accepts a JSON response with base64 audio (`audio`, `audioContent` or `content`)
 * or a binary audio response.
 */
export async function processAudioWithProvider(
  runtime: RuntimeProvider,
  input: { buffer: Buffer; mimeType: string },
): Promise<{ buffer: Buffer; mimeType: string; provider: string }> {
  const base = baseUrlOf(runtime);
  if (!base) throw new Error('Base URL is required for a custom audio processor');
  const auth = applyAuth(runtime);
  const url = urlWithQuery(joinUrl(base, runtime.config.path || ''), auth.query);
  const response = await rawFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth.headers },
    body: JSON.stringify({
      audio: input.buffer.toString('base64'),
      mimeType: input.mimeType,
      model: runtime.config.modelId || undefined,
      inputFormat: runtime.config.inputFormat || undefined,
      outputFormat: runtime.config.outputFormat || undefined,
      ...(runtime.config.params ?? {}),
    }),
    timeoutMs: runtime.timeoutMs,
  });
  if (!response.ok) failFromResponse('Audio processing provider', response);
  const contentType = response.headers['content-type']?.split(';')[0]?.trim() ?? '';
  if (response.data) {
    const b64 = response.data.audio ?? response.data.audioContent ?? response.data.content;
    if (typeof b64 !== 'string' || !b64) throw new Error('Audio processing provider returned no audio');
    const buffer = Buffer.from(b64, 'base64');
    if (!buffer.length) throw new Error('Audio processing provider returned empty audio');
    const configuredFormat = String(runtime.config.outputFormat || '').toLowerCase();
    const fallbackMime = configuredFormat === 'wav' ? 'audio/wav' : configuredFormat === 'ogg' || configuredFormat === 'opus' ? 'audio/ogg' : configuredFormat === 'mp3' ? 'audio/mpeg' : input.mimeType;
    return {
      buffer,
      mimeType: String(response.data.mimeType || response.data.contentType || fallbackMime),
      provider: `configured:${runtime.id}`,
    };
  }
  if (!response.buffer.length) throw new Error('Audio processing provider returned empty audio');
  return { buffer: response.buffer, mimeType: contentType || input.mimeType, provider: `configured:${runtime.id}` };
}

async function testVectorDatabase(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const base = baseUrlOf(runtime);
  if (runtime.adapter === 'pinecone') {
    if (!base) throw new Error('Base URL is required');
    const response = await rawFetch(joinUrl(base, runtime.config.testPath || '/indexes'), { headers: { ...runtime.headers, 'api-key': requireField(runtime, 'apiKey', 'API key', true) }, timeoutMs: runtime.timeoutMs });
    if (!response.ok) failFromResponse('Pinecone', response);
    return { message: 'Pinecone connection succeeded. The API key was accepted and indexes were listed.' };
  }
  if (runtime.adapter === 'qdrant') {
    if (!base) throw new Error('Base URL is required');
    const key = runtime.secrets.apiKey || '';
    const response = await rawFetch(joinUrl(base, runtime.config.testPath || '/collections'), { headers: { ...runtime.headers, ...(key ? { 'api-key': key } : {}) }, timeoutMs: runtime.timeoutMs });
    if (!response.ok) failFromResponse('Qdrant', response);
    return { message: 'Qdrant connection succeeded. Collections were listed.' };
  }
  if (runtime.adapter === 'weaviate') {
    if (!base) throw new Error('Base URL is required');
    const response = await rawFetch(joinUrl(base, runtime.config.testPath || '/v1/schema'), { headers: applyAuth(runtime).headers, timeoutMs: runtime.timeoutMs });
    if (!response.ok) failFromResponse('Weaviate', response);
    return { message: 'Weaviate connection succeeded. The schema was read.' };
  }
  return testGenericHttp(runtime);
}

async function testStripe(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const base = baseUrlOf(runtime) || 'https://api.stripe.com/v1';
  const response = await rawFetch(joinUrl(base, runtime.config.testPath || '/balance'), {
    headers: { ...runtime.headers, authorization: `Bearer ${requireField(runtime, 'apiKey', 'Secret key', true)}` },
    timeoutMs: runtime.timeoutMs,
  });
  if (!response.ok) failFromResponse('Stripe', response);
  return { message: 'Stripe connection succeeded. The secret key was accepted and the balance endpoint responded.' };
}

async function testPayPal(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const base = baseUrlOf(runtime) || 'https://api-m.sandbox.paypal.com';
  const clientId = requireField(runtime, 'publishableKey', 'Client ID');
  const clientSecret = requireField(runtime, 'apiSecret', 'Client secret', true);
  const response = await rawFetch(joinUrl(base, runtime.config.testPath || '/v1/oauth2/token'), {
    method: 'POST',
    headers: {
      ...runtime.headers,
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    timeoutMs: runtime.timeoutMs,
  });
  if (!response.ok) failFromResponse('PayPal', response);
  if (!response.data?.access_token) throw new Error('PayPal returned no access token');
  return { message: 'PayPal connection succeeded. The client credentials were accepted.' };
}

async function testSentry(runtime: RuntimeProvider): Promise<{ message: string; details?: Record<string, unknown> }> {
  const base = baseUrlOf(runtime) || 'https://sentry.io/api/0';
  const org = String(runtime.config.organizationSlug || '').trim();
  const pathValue = runtime.config.testPath || (org ? `/organizations/${encodeURIComponent(org)}/projects/` : '/');
  const response = await rawFetch(joinUrl(base, pathValue), {
    headers: { ...runtime.headers, authorization: `Bearer ${requireField(runtime, 'apiKey', 'Auth token', true)}` },
    timeoutMs: runtime.timeoutMs,
  });
  if (!response.ok) failFromResponse('Sentry', response);
  return { message: 'Sentry connection succeeded. The auth token was accepted.' };
}
