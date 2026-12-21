/**
 * Universal manual configuration tests.
 *
 * Boots the real API with PGlite and local protocol servers (HTTP and SMTP).
 * Covers the category catalog, CRUD, secret masking, encryption-at-rest
 * boundaries, real connection tests, retest rules, platform/tenant isolation,
 * audit logging and runtime wiring for STT, TTS, OCR, embeddings and storage.
 *
 * Run with: npm run test:configuration
 */
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const ROOT = process.cwd();
const API_PORT = 4950 + Math.floor(Math.random() * 35);
const MOCK_PORT = API_PORT + 60;
const SMTP_PORT = API_PORT + 120;
const BASE = `http://127.0.0.1:${API_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const DATA_DIR = 'data/test-configuration';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 600)}`}`);
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

/* ------------------------------ local mock HTTP ----------------------------- */

interface MockRequest {
  path: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

const mockRequests: MockRequest[] = [];

const mockServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    let body: any = null;
    try {
      const text = raw.toString('utf8');
      if (text && (text.startsWith('{') || text.startsWith('['))) body = JSON.parse(text);
    } catch {
      body = null;
    }
    const pathname = (req.url ?? '/').split('?')[0]!;
    const entry: MockRequest = { path: pathname, method: req.method ?? 'GET', headers: req.headers, body };
    mockRequests.push(entry);
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (pathname === '/health') {
      json(200, { ok: true, service: 'mock-config-server' });
      return;
    }
    if (pathname === '/protected') {
      const apiKey = req.headers['x-api-key'];
      const custom = req.headers['x-custom'];
      if (apiKey !== 'good-header-key' || custom !== 'header-value-1') {
        json(401, { error: { message: 'missing custom authentication header' } });
        return;
      }
      json(200, { ok: true, protected: true });
      return;
    }
    if (pathname === '/fail401') {
      json(401, { error: { message: 'invalid api key for mock service' } });
      return;
    }
    if (pathname === '/stt-platform') {
      if (req.headers.authorization !== 'Bearer platform-stt-secret') {
        json(401, { error: { message: 'bad platform stt key' } });
        return;
      }
      json(200, { text: 'platform transcript for bob', language: 'en' });
      return;
    }
    if (pathname === '/stt') {
      const auth = String(req.headers.authorization ?? '');
      if (!auth.startsWith('Bearer stt-secret-')) {
        json(401, { error: { message: 'bad stt key' } });
        return;
      }
      json(200, { text: 'mock transcript from alice stt', language: 'en' });
      return;
    }
    if (pathname === '/tts') {
      if (req.headers.authorization !== 'Bearer tts-secret-value') {
        json(401, { error: { message: 'bad tts key' } });
        return;
      }
      if (!body?.voice_id || !body?.model_id) {
        json(400, { error: { message: 'voice_id and model_id are required' } });
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(Buffer.from('ID3mock-audio-bytes'));
      return;
    }
    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((message: any) => message.role === 'user')?.content ?? '';
      const text = `Configured reply about: ${String(lastUser).slice(0, 80)}`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const word of text.split(' ')) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${word} ` } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (pathname === '/emb') {
      if (req.headers.authorization !== 'Bearer emb-secret-value') {
        json(401, { error: { message: 'bad embeddings key' } });
        return;
      }
      const inputs = Array.isArray(body?.input) ? body.input : [String(body?.input ?? '')];
      json(200, { data: inputs.map(() => ({ embedding: [0.1, 0.2, 0.3, 0.4] })), usage: { prompt_tokens: 3 } });
      return;
    }
    if (pathname === '/ocr') {
      if (req.headers.authorization !== 'Bearer ocr-secret-value') {
        json(401, { error: { message: 'bad ocr key' } });
        return;
      }
      json(200, { text: 'mock ocr text', pages: [{ pageNumber: 1, text: 'mock ocr page', confidence: 0.93 }] });
      return;
    }
    if (pathname === '/browser-test' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Config Browser Runtime</title></head><body><h1>Configured browser runtime</h1></body></html>');
      return;
    }
    if (pathname === '/audio-process') {
      if (req.method === 'GET') {
        json(200, { ok: true, service: 'mock-audio-processor' });
        return;
      }
      if (req.headers.authorization !== 'Bearer audio-secret-value') {
        json(401, { error: { message: 'bad audio processor key' } });
        return;
      }
      json(200, { audio: Buffer.from('processed-wav-bytes').toString('base64'), mimeType: 'audio/wav' });
      return;
    }
    if (pathname === '/whatsapp/123456789' && req.method === 'GET') {
      if (req.headers.authorization !== 'Bearer wa-access-token-secret') {
        json(401, { error: { message: 'bad whatsapp token' } });
        return;
      }
      json(200, { display_phone_number: '+15550001111', verified_name: 'Lumo Test Business', quality_rating: 'GREEN' });
      return;
    }
    if (pathname === '/whatsapp/123456789/messages' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer wa-access-token-secret') {
        json(401, { error: { message: 'bad whatsapp token' } });
        return;
      }
      json(200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.mock.1' }] });
      return;
    }
    if (pathname.startsWith('/telegram/bot')) {
      const parts = pathname.split('/');
      const method = parts[parts.length - 1];
      const tokenPart = parts[2] ?? '';
      if (tokenPart !== 'bot111222:TESTTOKENabcdefghijklmnopqrstuv') {
        json(401, { ok: false, description: 'bad telegram token' });
        return;
      }
      if (method === 'getMe') {
        json(200, { ok: true, result: { id: 555, is_bot: true, first_name: 'Lumo', username: 'lumo_test_bot' } });
        return;
      }
      if (method === 'setWebhook') {
        json(200, { ok: true, result: true });
        return;
      }
      if (method === 'getFile') {
        json(200, { ok: true, result: { file_id: String(body?.file_id ?? ''), file_path: 'voice/test.ogg' } });
        return;
      }
      if (method === 'sendMessage') {
        json(200, { ok: true, result: { message_id: 777, chat: { id: 1 }, text: String(body?.text ?? '') } });
        return;
      }
    }
    if (pathname === '/telegram/file/bot111222:TESTTOKENabcdefghijklmnopqrstuv/voice/test.ogg') {
      res.writeHead(200, { 'content-type': 'audio/ogg' });
      res.end(Buffer.alloc(2048, 1));
      return;
    }
    json(404, { error: { message: 'mock route not found' } });
  });
});

/* ------------------------------ local mock SMTP ----------------------------- */

const smtpState = {
  connections: 0,
  usernames: [] as string[],
  passwords: [] as string[],
  messages: [] as string[],
};

const smtpServer = net.createServer((socket) => {
  smtpState.connections += 1;
  socket.setEncoding('utf8');
  let buffer = '';
  let authStep = 0;
  let dataMode = false;
  let dataBuffer = '';
  socket.write('220 mock.local ESMTP Lumo test\r\n');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (dataMode) {
        if (line === '.') {
          dataMode = false;
          smtpState.messages.push(dataBuffer);
          dataBuffer = '';
          socket.write('250 OK queued\r\n');
        } else {
          dataBuffer += `${line}\n`;
        }
        continue;
      }
      if (authStep === 1) {
        smtpState.usernames.push(Buffer.from(line, 'base64').toString('utf8'));
        authStep = 2;
        socket.write('334 UGFzc3dvcmQ6\r\n');
        continue;
      }
      if (authStep === 2) {
        smtpState.passwords.push(Buffer.from(line, 'base64').toString('utf8'));
        authStep = 0;
        socket.write('235 2.7.0 Authentication successful\r\n');
        continue;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        socket.write('250-mock.local\r\n250 AUTH LOGIN\r\n');
      } else if (upper.startsWith('AUTH LOGIN')) {
        authStep = 1;
        socket.write('334 VXNlcm5hbWU6\r\n');
      } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO') || upper === 'RSET') {
        socket.write('250 OK\r\n');
      } else if (upper === 'DATA') {
        dataMode = true;
        socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (upper === 'QUIT') {
        socket.write('221 Bye\r\n');
        socket.end();
      } else {
        socket.write('250 OK\r\n');
      }
    }
  });
  socket.on('error', () => {});
});

/* --------------------------------- helpers ---------------------------------- */

interface Session {
  cookie: string;
  csrf: string;
  orgId: string;
  userId: string;
}

async function lumo(
  method: string,
  route: string,
  body?: unknown,
  options: { session?: Session } = {},
): Promise<{ status: number; data: any; text: string; response: Response }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (options.session) {
    headers.cookie = options.session.cookie;
    headers['x-org-id'] = options.session.orgId;
    if (method !== 'GET' && method !== 'HEAD') headers['x-csrf-token'] = options.session.csrf;
  }
  const response = await fetch(`${BASE}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, text, response };
}

async function register(email: string, name: string, workspaceName: string): Promise<Session> {
  const response = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'supersecret1', name, workspaceName }),
  });
  const data: any = await response.json();
  if (response.status >= 400) throw new Error(`register failed: ${response.status} ${JSON.stringify(data)}`);
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
  return {
    cookie: cookies.join('; '),
    csrf: data.csrfToken,
    userId: data.user.id,
    orgId: data.currentOrgId ?? data.workspaces[0]?.id,
  };
}

function makeWav(durationSeconds: number, sampleRate = 8000): Buffer {
  const byteRate = sampleRate * 2;
  const dataSize = Math.round(byteRate * durationSeconds);
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

async function uploadFile(session: Session, route: string, filename: string, content: string) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), filename);
  const response = await fetch(`${BASE}${route}`, {
    method: 'POST',
    headers: { cookie: session.cookie, 'x-org-id': session.orgId, 'x-csrf-token': session.csrf },
    body: form,
  });
  const text = await response.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

async function waitForServer(url: string, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

let server: ChildProcess | null = null;

async function main() {
  const dataDir = path.join(ROOT, DATA_DIR);
  fs.rmSync(dataDir, { recursive: true, force: true });

  await new Promise<void>((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => smtpServer.listen(SMTP_PORT, '127.0.0.1', resolve));

  server = spawn('npx', ['tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATA_DIR,
      DATABASE_URL: '',
      DATABASE_URL_UNPOOLED: '',
      APP_URL: BASE,
      PLATFORM_OWNER_EMAIL: 'alice@config.test',
      NODE_ENV: 'development',
      SSRF_ALLOW_PRIVATE: '1',
      LOG_LEVEL: 'warn',
      JOBS_POLL_MS: '400',
      // Browser runtime test: the configured provider selects firefox even
      // though the server environment prefers chromium only.
      TELEGRAM_API_BASE: `${MOCK}/telegram`,
      BROWSER_ENABLED: '1',
      BROWSER_ENGINES: 'chromium',
      BROWSER_ALLOW_TEST_SITE: '1',
      LD_LIBRARY_PATH: [path.join(ROOT, 'vendor', 'playwright-libs'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog: string[] = [];
  server.stdout?.on('data', (chunk) => serverLog.push(String(chunk)));
  server.stderr?.on('data', (chunk) => serverLog.push(String(chunk)));

  const started = await waitForServer(`${BASE}/health`);
  if (!started) {
    console.error('API did not start:\n' + serverLog.join(''));
    process.exit(1);
  }

  const health = await lumo('GET', '/health');
  check('API server boots and applies migration 034', health.status === 200 && health.data?.status === 'ok', health.data);

  const alice = await register('alice@config.test', 'Alice Config', 'Config Acme');
  const bob = await register('bob@config.test', 'Bob Config', 'Config Beta');
  await lumo('POST', '/api/auth/dev/bootstrap-owner', {}, { session: alice });
  check('two tenant workspaces created', Boolean(alice.orgId && bob.orgId) && alice.orgId !== bob.orgId);

  /* ------------------------------- 1. catalog ------------------------------- */

  section('Catalog and dynamic fields');
  const catalog = await lumo('GET', '/api/configuration/catalog', undefined, { session: alice });
  const categories: any[] = catalog.data?.categories ?? [];
  const categoryIds = categories.map((category) => category.id);
  const expectedCategories = [
    'stt', 'tts', 'voice_processing', 'audio_processing', 'ocr', 'image_generation', 'image_understanding',
    'video_processing', 'embeddings', 'vector_database', 'database', 'email', 'whatsapp', 'telegram',
    'integrations', 'browser_automation', 'storage', 'webhooks', 'payments', 'notifications', 'search',
    'maps', 'monitoring', 'other',
  ];
  check('catalog exposes all audited non-AI categories', expectedCategories.every((id) => categoryIds.includes(id)), categoryIds);
  check('every category has adapters and field metadata', categories.every((category) => category.adapters.length >= 1 && category.fields.length >= 1));
  const sttCategory = categories.find((category) => category.id === 'stt');
  const ttsCategory = categories.find((category) => category.id === 'tts');
  const sttFieldKeys = (sttCategory?.fields ?? []).map((field: any) => field.key);
  const ttsFieldKeys = (ttsCategory?.fields ?? []).map((field: any) => field.key);
  check('STT schema includes provider type, key, endpoint, model, language, audio format and extra format options', ['apiKey', 'modelId', 'language', 'audioFormat', 'requestFormat', 'responseTextPath', 'baseUrl'].every((key) => sttFieldKeys.includes(key)), sttFieldKeys);
  check('TTS schema includes voice ID, model, language, output format and speed', ['apiKey', 'modelId', 'voiceId', 'language', 'outputFormat', 'speed', 'baseUrl'].every((key) => ttsFieldKeys.includes(key)), ttsFieldKeys);
  check('STT supports a custom REST adapter', (sttCategory?.adapters ?? []).some((adapter: any) => adapter.id === 'custom_rest'));
  check('catalog reveals no provider credentials', !/apiKey\s*[:=]\s*["'][^"']+/.test(catalog.text));

  /* ------------------------- 2. validation and CRUD ------------------------- */

  section('Incomplete configuration, CRUD, conflicts and real tests');
  const incomplete = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'stt',
      name: 'Incomplete STT',
      adapter: 'custom_rest',
      baseUrl: `${MOCK}/stt`,
      secrets: { apiKey: 'incomplete-secret-value' },
    },
    { session: alice },
  );
  check('provider with missing required fields can be saved as incomplete', incomplete.status === 201 && incomplete.data?.provider?.isActive === false && incomplete.data?.provider?.completeness < 100 && incomplete.data.provider.missingFields.some((field: any) => field.key === 'modelId'), incomplete.data);
  const incompleteTest = await lumo('POST', `/api/configuration/providers/${incomplete.data.id}/test`, {}, { session: alice });
  check('incomplete provider cannot pass connection test', incompleteTest.status === 502 && incompleteTest.data?.ok === false && /Missing:/.test(incompleteTest.data?.message ?? ''), incompleteTest.data);
  const incompleteActivate = await lumo('PATCH', `/api/configuration/providers/${incomplete.data.id}`, { isActive: true }, { session: alice });
  check('untested provider cannot be activated', incompleteActivate.status === 400, incompleteActivate.data);
  const incompleteDefault = await lumo('POST', `/api/configuration/providers/${incomplete.data.id}/default`, {}, { session: alice });
  check('untested provider cannot be selected as default', incompleteDefault.status === 400, incompleteDefault.data);

  const sttSecretOld = 'stt-secret-old-value-123';
  const sttCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'stt',
      name: 'Alice STT',
      adapter: 'custom_rest',
      baseUrl: `${MOCK}/stt`,
      description: 'Primary voice transcription',
      config: { modelId: 'whisper-mock', language: 'en', audioFormat: 'wav', requestFormat: 'json_base64', responseTextPath: 'text', params: { customParam: 'value-1' } },
      secrets: { apiKey: sttSecretOld },
      headers: { 'X-Custom-Header': 'header-value-1' },
      capabilities: ['transcribe', 'timestamps'],
      docsUrl: 'https://docs.example.test/stt',
    },
    { session: alice },
  );
  const sttId = sttCreate.data?.id;
  check('complete custom STT provider created inactive', sttCreate.status === 201 && Boolean(sttId) && sttCreate.data.provider.isActive === false && sttCreate.data.provider.completeness === 100, sttCreate.data);
  check('create response masks secrets and header values', !sttCreate.text.includes(sttSecretOld) && !sttCreate.text.includes('header-value-1') && sttCreate.data.provider.secretHints.apiKey && sttCreate.data.provider.secretHints.apiKey !== sttSecretOld && sttCreate.data.provider.headerNames.includes('X-Custom-Header') && sttCreate.data.provider.headerHints['X-Custom-Header'] !== 'header-value-1', sttCreate.data.provider);
  check('custom provider parameters, capabilities and docs URL are stored', sttCreate.data.provider.config.params.customParam === 'value-1' && sttCreate.data.provider.capabilities.includes('transcribe') && sttCreate.data.provider.docsUrl === 'https://docs.example.test/stt', sttCreate.data.provider);

  const duplicate = await lumo(
    'POST',
    '/api/configuration/providers',
    { category: 'stt', name: 'alice stt', adapter: 'custom_rest', baseUrl: `${MOCK}/stt`, config: { modelId: 'whisper-mock' } },
    { session: alice },
  );
  check('duplicate provider name in same category is rejected without overwriting', duplicate.status === 409, duplicate.data);

  const sttTest = await lumo('POST', `/api/configuration/providers/${sttId}/test`, {}, { session: alice });
  const sttRequests = mockRequests.filter((request) => request.path === '/stt');
  check('real STT test sends a probe request and succeeds', sttTest.status === 200 && sttTest.data?.ok === true && sttRequests.length === 1 && sttRequests[0]?.headers.authorization === `Bearer ${sttSecretOld}` && sttRequests[0]?.headers['x-custom-header'] === 'header-value-1', { test: sttTest.data, requests: sttRequests.length });
  check('STT test explains possible billable request', /billable/i.test(sttTest.data?.message ?? ''), sttTest.data?.message);

  const sttActivate = await lumo('PATCH', `/api/configuration/providers/${sttId}`, { isActive: true }, { session: alice });
  const sttGet = await lumo('GET', `/api/configuration/providers/${sttId}`, undefined, { session: alice });
  check('tested provider can be activated and becomes operational', sttActivate.status === 200 && sttGet.data?.provider?.isActive === true && sttGet.data?.provider?.status === 'operational', { activate: sttActivate.data, provider: sttGet.data?.provider });
  const sttDefault = await lumo('POST', `/api/configuration/providers/${sttId}/default`, {}, { session: alice });
  const sttDefaultGet = await lumo('GET', `/api/configuration/providers/${sttId}`, undefined, { session: alice });
  check('operational provider can be selected as default', sttDefault.status === 200 && sttDefaultGet.data?.provider?.isDefault === true, { default: sttDefault.data, isDefault: sttDefaultGet.data?.provider?.isDefault, status: sttDefaultGet.data?.provider?.status, id: sttDefaultGet.data?.provider?.id });

  const sttSecretNew = 'stt-secret-rotated-value-456';
  const oldHint = sttGet.data.provider.secretHints.apiKey;
  const rotate = await lumo('PATCH', `/api/configuration/providers/${sttId}`, { secrets: { apiKey: sttSecretNew } }, { session: alice });
  check('credential rotation invalidates the previous test and deactivates the provider', rotate.status === 200 && rotate.data?.requiresRetest === true && rotate.data?.isActive === false && !rotate.text.includes(sttSecretNew) && rotate.data.provider.secretHints.apiKey !== oldHint, rotate.data);
  const activateAfterChange = await lumo('PATCH', `/api/configuration/providers/${sttId}`, { isActive: true }, { session: alice });
  check('provider with changed credential cannot be reactivated before retest', activateAfterChange.status === 400, activateAfterChange.data);
  const sttRetest = await lumo('POST', `/api/configuration/providers/${sttId}/test`, {}, { session: alice });
  const lastSttRequest = mockRequests.filter((request) => request.path === '/stt').at(-1);
  check('retest uses rotated credential and succeeds', sttRetest.status === 200 && lastSttRequest?.headers.authorization === `Bearer ${sttSecretNew}`, { test: sttRetest.data, auth: lastSttRequest?.headers.authorization });
  await lumo('PATCH', `/api/configuration/providers/${sttId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${sttId}/default`, {}, { session: alice });

  const rename = await lumo('PATCH', `/api/configuration/providers/${sttId}`, { name: 'Alice STT v2' }, { session: alice });
  const renameGet = await lumo('GET', `/api/configuration/providers/${sttId}`, undefined, { session: alice });
  check('non-secret edit keeps saved secret, test status and activation', rename.status === 200 && rename.data?.requiresRetest === false && rename.data?.isActive === true && renameGet.data.provider.name === 'Alice STT v2' && renameGet.data.provider.secretHints.apiKey === rotate.data.provider.secretHints.apiKey, rename.data);

  /* ----------------------------- 3. voice runtime --------------------------- */

  section('Voice runtime (STT endpoint and TTS fallback)');
  const voiceStatus = await lumo('GET', '/api/voice/status', undefined, { session: alice });
  check('voice status reports the default operational STT provider', voiceStatus.status === 200 && voiceStatus.data?.stt?.id === sttId && voiceStatus.data?.stt?.operational === true, voiceStatus.data);
  const transcribe = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: Buffer.from('RIFFmock-wav-bytes').toString('base64'), mimeType: 'audio/wav', language: 'en' },
    { session: alice },
  );
  const lastTranscribeRequest = mockRequests.filter((request) => request.path === '/stt').at(-1);
  check('STT transcription endpoint uses the configured provider and preserved custom headers', transcribe.status === 200 && transcribe.data?.text === 'mock transcript from alice stt' && transcribe.data?.provider === 'Alice STT v2' && lastTranscribeRequest?.headers['x-custom-header'] === 'header-value-1', { response: transcribe.data, header: lastTranscribeRequest?.headers['x-custom-header'] });

  /* ------------------- 3b. audio processing and voice limits ---------------- */

  section('Audio processing and voice processing runtime limits');
  const audioProcCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'audio_processing',
      name: 'Alice Audio Cleanup',
      adapter: 'custom_rest',
      baseUrl: `${MOCK}/audio-process`,
      config: { modelId: 'denoise', inputFormat: 'wav', outputFormat: 'wav' },
      secrets: { apiKey: 'audio-secret-value' },
    },
    { session: alice },
  );
  const audioProcId = audioProcCreate.data?.id;
  const audioProcTest = await lumo('POST', `/api/configuration/providers/${audioProcId}/test`, {}, { session: alice });
  check('audio processing provider passes a real connection test', audioProcCreate.status === 201 && audioProcTest.status === 200 && audioProcTest.data?.ok === true, { create: audioProcCreate.data, test: audioProcTest.data });
  await lumo('PATCH', `/api/configuration/providers/${audioProcId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${audioProcId}/default`, {}, { session: alice });
  const procTranscribe = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: Buffer.from('RIFFraw-wav-bytes').toString('base64'), mimeType: 'audio/wav' },
    { session: alice },
  );
  const processedRequest = mockRequests.filter((request) => request.path === '/stt').at(-1);
  const processedAudio = processedRequest?.body?.audio ? Buffer.from(String(processedRequest.body.audio), 'base64').toString('utf8') : '';
  check('configured audio processor runs before STT and its output is transcribed', procTranscribe.status === 200 && processedAudio === 'processed-wav-bytes', { status: procTranscribe.status, processedAudio, response: procTranscribe.data });

  const voiceProcCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'voice_processing',
      name: 'Alice Voice Limits',
      adapter: 'builtin',
      config: { maxAudioMb: 1, maxDurationSeconds: 5, transcriptionLanguage: 'am', retries: 0, inputFormat: 'auto' },
    },
    { session: alice },
  );
  const voiceProcId = voiceProcCreate.data?.id;
  const voiceProcTest = await lumo('POST', `/api/configuration/providers/${voiceProcId}/test`, {}, { session: alice });
  check('voice processing limits pass validation test', voiceProcCreate.status === 201 && voiceProcTest.status === 200 && voiceProcTest.data?.ok === true && /1 MB/.test(voiceProcTest.data?.message ?? ''), { create: voiceProcCreate.data, test: voiceProcTest.data });
  await lumo('PATCH', `/api/configuration/providers/${voiceProcId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${voiceProcId}/default`, {}, { session: alice });
  const voiceStatusLimits = await lumo('GET', '/api/voice/status', undefined, { session: alice });
  check(
    'voice status exposes the effective configured limits',
    voiceStatusLimits.data?.effectiveLimits?.configured === true &&
      voiceStatusLimits.data?.effectiveLimits?.maxAudioMb === 1 &&
      voiceStatusLimits.data?.effectiveLimits?.maxDurationSeconds === 5 &&
      voiceStatusLimits.data?.effectiveLimits?.transcriptionLanguage === 'am',
    voiceStatusLimits.data?.effectiveLimits,
  );
  const sttCallsBeforeOversize = mockRequests.filter((request) => request.path === '/stt').length;
  const oversized = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: Buffer.alloc(1.05 * 1024 * 1024, 7).toString('base64'), mimeType: 'audio/wav' },
    { session: alice },
  );
  const sttCallsAfterOversize = mockRequests.filter((request) => request.path === '/stt').length;
  check(
    'audio above the configured size limit is rejected before the STT provider is called',
    oversized.status === 400 && /configured limit of 1 MB/.test(oversized.data?.error?.message ?? '') && sttCallsAfterOversize === sttCallsBeforeOversize,
    { status: oversized.status, body: oversized.data, before: sttCallsBeforeOversize, after: sttCallsAfterOversize },
  );
  const sttCallsBeforeDuration = mockRequests.filter((request) => request.path === '/stt').length;
  const overDurationExplicit = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: Buffer.from('UklGRg==').toString('base64'), mimeType: 'audio/wav', durationSeconds: 30 },
    { session: alice },
  );
  check(
    'transcription endpoint rejects over-length audio by durationSeconds before calling STT',
    overDurationExplicit.status === 400 && /exceeds the configured limit of 5 seconds/.test(overDurationExplicit.data?.error?.message ?? '') && mockRequests.filter((request) => request.path === '/stt').length === sttCallsBeforeDuration,
    { status: overDurationExplicit.status, body: overDurationExplicit.data },
  );
  const overDurationWav = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: makeWav(6).toString('base64'), mimeType: 'audio/wav' },
    { session: alice },
  );
  check(
    'transcription endpoint rejects over-length WAV audio detected from its header',
    overDurationWav.status === 400 && /exceeds the configured limit of 5 seconds/.test(overDurationWav.data?.error?.message ?? '') && mockRequests.filter((request) => request.path === '/stt').length === sttCallsBeforeDuration,
    { status: overDurationWav.status, body: overDurationWav.data },
  );
  const atDurationLimit = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: makeWav(5).toString('base64'), mimeType: 'audio/wav' },
    { session: alice },
  );
  check(
    'transcription endpoint accepts audio at the configured duration limit',
    atDurationLimit.status === 200 && atDurationLimit.data?.text === 'mock transcript from alice stt' && mockRequests.filter((request) => request.path === '/stt').length === sttCallsBeforeDuration + 1,
    { status: atDurationLimit.status, body: atDurationLimit.data },
  );
  const langTranscribe = await lumo(
    'POST',
    '/api/voice/stt/transcribe',
    { audioBase64: Buffer.from('UklGRm1vY2s=').toString('base64'), mimeType: 'audio/wav' },
    { session: alice },
  );
  const langRequest = mockRequests.filter((request) => request.path === '/stt').at(-1);
  check(
    'configured default transcription language is sent to the STT provider',
    langTranscribe.status === 200 && langRequest?.body?.language === 'am',
    { status: langTranscribe.status, language: langRequest?.body?.language, response: langTranscribe.data },
  );

  const ttsCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'tts',
      name: 'Alice TTS',
      adapter: 'custom_rest',
      baseUrl: `${MOCK}/tts`,
      config: { modelId: 'tts-model-mock', voiceId: 'voice-1', language: 'en-US', outputFormat: 'mp3', requestFormat: 'json' },
      secrets: { apiKey: 'tts-secret-value' },
    },
    { session: alice },
  );
  const ttsId = ttsCreate.data?.id;
  const ttsTest = await lumo('POST', `/api/configuration/providers/${ttsId}/test`, {}, { session: alice });
  check('real TTS test synthesises a short clip', ttsTest.status === 200 && ttsTest.data?.ok === true && /billable/i.test(ttsTest.data?.message ?? ''), ttsTest.data);
  await lumo('PATCH', `/api/configuration/providers/${ttsId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${ttsId}/default`, {}, { session: alice });

  const aiProvider = await lumo(
    'POST',
    '/api/providers',
    {
      name: 'Config Mock AI',
      kind: 'openai_compatible',
      baseUrl: `${MOCK}/v1`,
      apiKey: 'sk-config-mock',
      models: [{ modelId: 'config-mock', displayName: 'Config Mock' }],
    },
    { session: alice },
  );
  const aiProviderId = aiProvider.data?.id;
  const agentCreate = await lumo(
    'POST',
    '/api/agents',
    { name: 'Voice Agent', instructions: 'Answer briefly.', aiProviderId, aiModel: 'config-mock' },
    { session: alice },
  );
  const agentId = agentCreate.data?.agent?.id;
  check('agent created with a mock AI provider for runtime checks', aiProvider.status === 201 && Boolean(aiProviderId) && agentCreate.status === 201 && Boolean(agentId), { provider: aiProvider.data, agent: agentCreate.data });
  const synthesize = await fetch(`${BASE}/api/voice/synthesize`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: alice.cookie,
      'x-org-id': alice.orgId,
      'x-csrf-token': alice.csrf,
    },
    body: JSON.stringify({ agentId, text: 'Hello from configured TTS' }),
  });
  const audioBuffer = Buffer.from(await synthesize.arrayBuffer());
  check('agent voice synthesis falls back to the configured TTS provider', synthesize.status === 200 && String(synthesize.headers.get('content-type')).includes('audio/mpeg') && audioBuffer.toString('utf8') === 'ID3mock-audio-bytes', { status: synthesize.status, body: audioBuffer.toString('utf8').slice(0, 200) });

  /* ------------------------------- 4. embeddings ---------------------------- */

  section('Embeddings runtime');
  const embCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'embeddings',
      name: 'Alice Embeddings',
      adapter: 'custom_rest',
      baseUrl: MOCK,
      config: { modelId: 'embed-model-mock', path: '/emb', requestFormat: 'openai_embeddings', dimensions: 8 },
      secrets: { apiKey: 'emb-secret-value' },
    },
    { session: alice },
  );
  const embId = embCreate.data?.id;
  const embTest = await lumo('POST', `/api/configuration/providers/${embId}/test`, {}, { session: alice });
  check('real embeddings test sends text and receives vectors', embTest.status === 200 && embTest.data?.ok === true, embTest.data);
  await lumo('PATCH', `/api/configuration/providers/${embId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${embId}/default`, {}, { session: alice });
  const knowledgeStatus = await lumo('GET', '/api/knowledge', undefined, { session: alice });
  check('knowledge embedding status reports the configured provider', knowledgeStatus.status === 200 && knowledgeStatus.data?.embedding?.mode === 'provider' && /Alice Embeddings/.test(knowledgeStatus.data?.embedding?.label ?? ''), knowledgeStatus.data?.embedding);
  const beforeSearch = mockRequests.filter((request) => request.path === '/emb').length;
  const search = await lumo('POST', '/api/knowledge/search', { query: 'configured embeddings probe' }, { session: alice });
  const afterSearch = mockRequests.filter((request) => request.path === '/emb').length;
  check('knowledge search embeds the query through the configured provider', search.status === 200 && afterSearch > beforeSearch, { status: search.status, beforeSearch, afterSearch, data: search.data });

  /* ---------------------------------- 5. OCR -------------------------------- */

  section('OCR runtime');
  const ocrCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'ocr',
      name: 'Alice OCR',
      adapter: 'custom_rest',
      baseUrl: `${MOCK}/ocr`,
      config: { requestFormat: 'json_base64', languages: ['eng'], formats: ['image'], responseTextPath: 'text' },
      secrets: { apiKey: 'ocr-secret-value' },
    },
    { session: alice },
  );
  const ocrId = ocrCreate.data?.id;
  const ocrTest = await lumo('POST', `/api/configuration/providers/${ocrId}/test`, {}, { session: alice });
  check('real OCR test posts a tiny image and reads text', ocrTest.status === 200 && ocrTest.data?.ok === true && mockRequests.some((request) => request.path === '/ocr'), ocrTest.data);
  await lumo('PATCH', `/api/configuration/providers/${ocrId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${ocrId}/default`, {}, { session: alice });
  const ocrCaps = await lumo('GET', '/api/documents/capabilities', undefined, { session: alice });
  check('document capabilities expose the configured OCR provider', ocrCaps.status === 200 && /alice ocr \(configured ocr\)/i.test(JSON.stringify(ocrCaps.data)), ocrCaps.data?.providers);

  /* -------------------------------- 6. storage ------------------------------ */

  section('Storage runtime');
  const storageCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    { category: 'storage', name: 'Alice Local Storage', adapter: 'local_disk', config: { localPath: 'uploads-config-test' } },
    { session: alice },
  );
  const storageId = storageCreate.data?.id;
  const storageTest = await lumo('POST', `/api/configuration/providers/${storageId}/test`, {}, { session: alice });
  check('local storage test writes, reads and deletes a probe file', storageTest.status === 200 && storageTest.data?.ok === true, storageTest.data);
  await lumo('PATCH', `/api/configuration/providers/${storageId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${storageId}/default`, {}, { session: alice });
  const upload = await uploadFile(alice, '/api/knowledge/upload', 'stored.txt', 'Storage runtime probe content for Lumo.');
  const customFiles = listFilesRecursive(path.join(dataDir, 'uploads-config-test'));
  check('knowledge upload writes through the configured storage provider', upload.status === 201 && customFiles.length >= 1, { upload: upload.data, files: customFiles.length });

  /* ---------------------------- 7. email and SMTP --------------------------- */

  section('Email and SMTP connection test');
  const emailCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'email',
      name: 'Alice SMTP',
      adapter: 'smtp',
      config: { smtpHost: '127.0.0.1', smtpPort: SMTP_PORT, smtpSecure: false, smtpUser: 'mailer@example.test', fromAddress: 'no-reply@example.test', fromName: 'Lumo Test' },
      secrets: { smtpPassword: 'smtp-password-secret' },
    },
    { session: alice },
  );
  const emailId = emailCreate.data?.id;
  const emailTest = await lumo('POST', `/api/configuration/providers/${emailId}/test`, {}, { session: alice });
  check('SMTP test performs a real EHLO + AUTH LOGIN without sending mail', emailTest.status === 200 && emailTest.data?.ok === true && smtpState.passwords.includes('smtp-password-secret') && smtpState.messages.length === 0, { test: emailTest.data, passwords: smtpState.passwords.length, messages: smtpState.messages.length });
  check('SMTP password is not returned by API responses', !emailTest.text.includes('smtp-password-secret') && !emailCreate.text.includes('smtp-password-secret'));

  /* ----------------------- 8. generic HTTP and failure ---------------------- */

  section('Custom REST providers, auth headers and meaningful failures');
  const genericCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'other',
      name: 'Custom Protected API',
      adapter: 'custom_rest',
      baseUrl: MOCK,
      config: { testPath: '/protected', testMethod: 'GET', authMode: 'api_key_header', authHeaderName: 'X-API-Key' },
      secrets: { apiKey: 'good-header-key' },
      headers: { 'X-Custom': 'header-value-1' },
    },
    { session: alice },
  );
  const customId = genericCreate.data?.id;
  const customTest = await lumo('POST', `/api/configuration/providers/${customId}/test`, {}, { session: alice });
  check('custom REST test sends configured auth method and encrypted custom headers', customTest.status === 200 && customTest.data?.ok === true && mockRequests.some((request) => request.path === '/protected' && request.headers['x-api-key'] === 'good-header-key' && request.headers['x-custom'] === 'header-value-1'), customTest.data);

  const failSecret = 'failing-provider-secret-value';
  const failCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    { category: 'other', name: 'Failing Service', adapter: 'generic_http', baseUrl: MOCK, config: { testPath: '/fail401' }, secrets: { apiKey: failSecret } },
    { session: alice },
  );
  const failId = failCreate.data?.id;
  const failTest = await lumo('POST', `/api/configuration/providers/${failId}/test`, {}, { session: alice });
  const failGet = await lumo('GET', `/api/configuration/providers/${failId}`, undefined, { session: alice });
  check('real failed test returns 401 reason and stores last error', failTest.status === 502 && failTest.data?.ok === false && /401/.test(failTest.data?.message ?? '') && failGet.data?.provider?.lastTestStatus === 'error' && Boolean(failGet.data?.provider?.lastTestError), { test: failTest.data, provider: failGet.data?.provider });
  check('failure response and audit-safe provider view do not leak the key', !failTest.text.includes(failSecret) && !failGet.text.includes(failSecret));

  const missingBase = await lumo(
    'POST',
    '/api/configuration/providers',
    { category: 'other', name: 'Missing Endpoint', adapter: 'custom_rest' },
    { session: alice },
  );
  const missingBaseTest = await lumo('POST', `/api/configuration/providers/${missingBase.data.id}/test`, {}, { session: alice });
  check('missing base URL reports a clear validation failure', missingBaseTest.status === 502 && /Base URL/.test(missingBaseTest.data?.message ?? ''), missingBaseTest.data);

  const deleted = await lumo('DELETE', `/api/configuration/providers/${failId}`, undefined, { session: alice });
  const deletedGet = await lumo('GET', `/api/configuration/providers/${failId}`, undefined, { session: alice });
  check('provider delete removes the configuration', deleted.status === 200 && deletedGet.status === 404, deleted.data);

  /* ---------------------- 9. platform and tenant isolation ------------------ */

  section('Platform owner providers and tenant isolation');
  const platformCreate = await lumo(
    'POST',
    '/api/admin/configuration/providers',
    {
      category: 'stt',
      name: 'Platform STT',
      adapter: 'custom_rest',
      baseUrl: `${MOCK}/stt-platform`,
      config: { modelId: 'platform-whisper', language: 'en', requestFormat: 'json_base64', responseTextPath: 'text' },
      secrets: { apiKey: 'platform-stt-secret' },
    },
    { session: alice },
  );
  const platformId = platformCreate.data?.id;
  check('platform owner creates a platform-wide STT provider', platformCreate.status === 201 && platformCreate.data?.provider?.scope === 'platform' && !platformCreate.text.includes('platform-stt-secret'), platformCreate.data);
  const platformTest = await lumo('POST', `/api/admin/configuration/providers/${platformId}/test`, {}, { session: alice });
  await lumo('PATCH', `/api/admin/configuration/providers/${platformId}`, { isActive: true }, { session: alice });
  const platformDefault = await lumo('POST', `/api/admin/configuration/providers/${platformId}/default`, {}, { session: alice });
  check('platform owner tests, activates and defaults the global provider', platformTest.status === 200 && platformDefault.status === 200, { test: platformTest.data, default: platformDefault.data });

  const bobList = await lumo('GET', '/api/configuration/providers?category=stt', undefined, { session: bob });
  const bobProviders: any[] = bobList.data?.providers ?? [];
  check('tenant sees platform providers but no other tenant provider', bobProviders.some((provider) => provider.id === platformId && provider.scope === 'platform' && provider.isDefault === true && provider.secretHints.apiKey && provider.secretHints.apiKey !== 'platform-stt-secret') && !bobProviders.some((provider) => provider.id === sttId || provider.name.startsWith('Alice STT')), bobProviders.map((provider) => ({ id: provider.id, name: provider.name, scope: provider.scope, isDefault: provider.isDefault, secretHints: provider.secretHints })));
  check('tenant response never leaks platform or other tenant secrets', !bobList.text.includes('platform-stt-secret') && !bobList.text.includes(sttSecretOld) && !bobList.text.includes(sttSecretNew));

  const bobReadAlice = await lumo('GET', `/api/configuration/providers/${sttId}`, undefined, { session: bob });
  const bobPatchAlice = await lumo('PATCH', `/api/configuration/providers/${sttId}`, { name: 'Hijacked' }, { session: bob });
  const bobDeleteAlice = await lumo('DELETE', `/api/configuration/providers/${sttId}`, undefined, { session: bob });
  const bobTestAlice = await lumo('POST', `/api/configuration/providers/${sttId}/test`, {}, { session: bob });
  check('another tenant cannot read, edit, delete or test an organization provider', bobReadAlice.status === 404 && bobPatchAlice.status === 404 && bobDeleteAlice.status === 404 && bobTestAlice.status === 404, { read: bobReadAlice.status, patch: bobPatchAlice.status, delete: bobDeleteAlice.status, test: bobTestAlice.status });

  const bobPatchPlatform = await lumo('PATCH', `/api/configuration/providers/${platformId}`, { name: 'Tenant Hijack' }, { session: bob });
  const bobDeletePlatform = await lumo('DELETE', `/api/configuration/providers/${platformId}`, undefined, { session: bob });
  const bobDefaultPlatform = await lumo('POST', `/api/configuration/providers/${platformId}/default`, {}, { session: bob });
  const bobTestPlatform = await lumo('POST', `/api/configuration/providers/${platformId}/test`, {}, { session: bob });
  check('tenant cannot modify, delete, default or test platform providers', bobPatchPlatform.status === 403 && bobDeletePlatform.status === 403 && bobDefaultPlatform.status === 403 && bobTestPlatform.status === 403, { patch: bobPatchPlatform.status, delete: bobDeletePlatform.status, default: bobDefaultPlatform.status, test: bobTestPlatform.status });

  const bobAdmin = await lumo('GET', '/api/admin/configuration/providers', undefined, { session: bob });
  const bobAdminCreate = await lumo('POST', '/api/admin/configuration/providers', { category: 'other', name: 'Rogue', adapter: 'generic_http', baseUrl: MOCK }, { session: bob });
  check('non-owner cannot use platform configuration routes', bobAdmin.status === 403 && bobAdminCreate.status === 403, { list: bobAdmin.status, create: bobAdminCreate.status });

  const bobVoice = await lumo('GET', '/api/voice/status', undefined, { session: bob });
  check('tenant without its own STT resolves the platform default', bobVoice.status === 200 && bobVoice.data?.stt?.id === platformId && bobVoice.data?.stt?.name === 'Platform STT' && bobVoice.data?.stt?.operational === true, bobVoice.data);
  const bobTranscribe = await lumo('POST', '/api/voice/stt/transcribe', { audioBase64: Buffer.from('UklGRg==').toString('base64'), mimeType: 'audio/wav' }, { session: bob });
  check('tenant STT runtime uses the platform default provider', bobTranscribe.status === 200 && bobTranscribe.data?.text === 'platform transcript for bob' && bobTranscribe.data?.provider === 'Platform STT', bobTranscribe.data);

  const aliceVoiceAgain = await lumo('GET', '/api/voice/status', undefined, { session: alice });
  const aliceTranscribeAgain = await lumo('POST', '/api/voice/stt/transcribe', { audioBase64: Buffer.from('UklGRg==').toString('base64'), mimeType: 'audio/wav' }, { session: alice });
  check('organization STT default overrides the platform default for that tenant', aliceVoiceAgain.data?.stt?.id === sttId && aliceTranscribeAgain.data?.text === 'mock transcript from alice stt' && aliceTranscribeAgain.data?.provider === 'Alice STT v2', { voice: aliceVoiceAgain.data?.stt, transcribe: aliceTranscribeAgain.data });

  /* ------------------- 9b. WhatsApp and Telegram runtime -------------------- */

  section('WhatsApp and Telegram delivery runtime');
  const deliveryClient = await lumo('POST', '/api/delivery/clients', { name: 'Config Delivery Client', type: 'business' }, { session: alice });
  const deliveryDeployment = await lumo(
    'POST',
    '/api/delivery/deployments',
    { clientId: deliveryClient.data?.id, agentId, name: 'Config Delivery Deployment' },
    { session: alice },
  );
  const deliveryDeploymentId = deliveryDeployment.data?.id;
  const deliveryPublished = await lumo('POST', `/api/delivery/deployments/${deliveryDeploymentId}/publish`, {}, { session: alice });
  check('delivery deployment created and published for channel runtime tests', deliveryClient.status === 201 && deliveryDeployment.status === 201 && deliveryPublished.status === 200, { client: deliveryClient.status, deployment: deliveryDeployment.data, publish: deliveryPublished.data });

  const whatsappCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'whatsapp',
      name: 'Alice WhatsApp Cloud',
      adapter: 'meta_cloud',
      baseUrl: `${MOCK}/whatsapp`,
      config: { phoneNumberId: '123456789', wabaId: '999000' },
      secrets: { accessToken: 'wa-access-token-secret', appSecret: 'wa-app-secret-value', verifyToken: 'wa-verify-token' },
    },
    { session: alice },
  );
  const whatsappId = whatsappCreate.data?.id;
  const whatsappTest = await lumo('POST', `/api/configuration/providers/${whatsappId}/test`, {}, { session: alice });
  check('WhatsApp provider passes a real Graph API verification test', whatsappCreate.status === 201 && whatsappTest.status === 200 && whatsappTest.data?.ok === true && /Lumo Test Business/.test(whatsappTest.data?.message ?? ''), { test: whatsappTest.data });
  await lumo('PATCH', `/api/configuration/providers/${whatsappId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${whatsappId}/default`, {}, { session: alice });
  const whatsappChannel = await lumo(
    'POST',
    `/api/delivery/deployments/${deliveryDeploymentId}/channels/whatsapp`,
    { useConfiguredProvider: true },
    { session: alice },
  );
  const whatsappChannelKey = whatsappChannel.data?.publicKey;
  const whatsappVerifyRequests = mockRequests.filter((request) => request.path === '/whatsapp/123456789' && request.method === 'GET');
  check(
    'WhatsApp delivery channel connects with the configured provider and its phone number',
    whatsappChannel.status === 201 && whatsappChannel.data?.status === 'active' && whatsappChannel.data?.config?.phoneNumberId === '123456789' && whatsappChannel.data?.verifyToken === 'wa-verify-token' && whatsappVerifyRequests.length >= 2 && !whatsappChannel.text.includes('wa-access-token-secret'),
    { channel: whatsappChannel.data, verifyRequests: whatsappVerifyRequests.length },
  );
  const whatsappChallenge = await fetch(`${BASE}/api/public/delivery/whatsapp/${whatsappChannelKey}?hub.mode=subscribe&hub.verify_token=wa-verify-token&hub.challenge=challenge-123`);
  const whatsappChallengeWrong = await fetch(`${BASE}/api/public/delivery/whatsapp/${whatsappChannelKey}?hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=challenge-123`);
  check('WhatsApp webhook challenge verifies through the configured provider token', whatsappChallenge.status === 200 && (await whatsappChallenge.text()) === 'challenge-123' && whatsappChallengeWrong.status === 403, { ok: whatsappChallenge.status, wrong: whatsappChallengeWrong.status });
  const whatsappPayload = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '123456789' }, messages: [] } }] }] });
  const whatsappBadSignature = await lumo('POST', `/api/public/delivery/whatsapp/${whatsappChannelKey}`, JSON.parse(whatsappPayload));
  check('WhatsApp webhook rejects a request without a valid provider signature', whatsappBadSignature.status === 403 || /invalid/i.test(whatsappBadSignature.data?.error?.message ?? ''), { status: whatsappBadSignature.status, body: whatsappBadSignature.data });
  const whatsappInbound = {
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: '123456789' },
              contacts: [{ wa_id: '15551234567', profile: { name: 'Valid Sender' } }],
              messages: [
                {
                  id: 'wamid.valid.inbound.1',
                  from: '15551234567',
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: 'hello from configured whatsapp' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  const whatsappRaw = JSON.stringify(whatsappInbound);
  const whatsappSignature = crypto.createHmac('sha256', 'wa-app-secret-value').update(whatsappRaw).digest('hex');
  const whatsappOutboundBefore = mockRequests.filter((request) => request.path === '/whatsapp/123456789/messages' && request.method === 'POST').length;
  const whatsappValid = await fetch(`${BASE}/api/public/delivery/whatsapp/${whatsappChannelKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${whatsappSignature}` },
    body: whatsappRaw,
  });
  const whatsappValidData = await whatsappValid.json() as any;
  const whatsappOutbound = mockRequests.filter((request) => request.path === '/whatsapp/123456789/messages' && request.method === 'POST').at(-1);
  check(
    'WhatsApp webhook with a valid provider signature sends the agent reply through the configured provider',
    whatsappValid.status === 200 &&
      whatsappValidData?.ok === true &&
      whatsappValidData?.processed === 1 &&
      mockRequests.filter((request) => request.path === '/whatsapp/123456789/messages' && request.method === 'POST').length === whatsappOutboundBefore + 1 &&
      whatsappOutbound?.headers.authorization === 'Bearer wa-access-token-secret' &&
      whatsappOutbound?.body?.to === '15551234567' &&
      /Configured reply about: hello from configured whatsapp/.test(String(whatsappOutbound?.body?.text?.body ?? '')),
    { status: whatsappValid.status, body: whatsappValidData, outbound: whatsappOutbound?.body },
  );

  const telegramToken = '111222:TESTTOKENabcdefghijklmnopqrstuv';
  const telegramCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'telegram',
      name: 'Alice Telegram Bot',
      adapter: 'bot_api',
      baseUrl: `${MOCK}/telegram`,
      secrets: { botToken: telegramToken },
    },
    { session: alice },
  );
  const telegramId = telegramCreate.data?.id;
  const telegramTest = await lumo('POST', `/api/configuration/providers/${telegramId}/test`, {}, { session: alice });
  check('Telegram provider passes a real getMe test', telegramCreate.status === 201 && telegramTest.status === 200 && telegramTest.data?.ok === true && /lumo_test_bot/.test(telegramTest.data?.message ?? ''), { test: telegramTest.data });
  await lumo('PATCH', `/api/configuration/providers/${telegramId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${telegramId}/default`, {}, { session: alice });
  const telegramChannel = await lumo(
    'POST',
    `/api/delivery/deployments/${deliveryDeploymentId}/channels/telegram`,
    { useConfiguredProvider: true },
    { session: alice },
  );
  const telegramChannelKey = telegramChannel.data?.channel?.publicKey;
  const telegramSetWebhook = mockRequests.filter((request) => request.path.endsWith('/setWebhook')).at(-1);
  check(
    'Telegram delivery channel connects with the configured bot provider and registers the webhook',
    telegramChannel.status === 201 && telegramChannel.data?.channel?.status === 'active' && telegramChannel.data?.botUsername === 'lumo_test_bot' && Boolean(telegramChannelKey) && /\/api\/public\/delivery\/telegram\//.test(String(telegramSetWebhook?.body?.url ?? '')) && !telegramChannel.text.includes(telegramToken),
    { response: telegramChannel.data, setWebhookUrl: telegramSetWebhook?.body?.url },
  );
  const telegramWrongSecret = await fetch(`${BASE}/api/public/delivery/telegram/${telegramChannelKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong-secret' },
    body: JSON.stringify({ message: { text: 'hello', from: { id: 42 }, chat: { id: 42 } } }),
  });
  const telegramWrongSecretData = await telegramWrongSecret.json().catch(() => null);
  check('Telegram delivery webhook rejects a wrong webhook secret', telegramWrongSecret.status === 403, { status: telegramWrongSecret.status, body: telegramWrongSecretData });
  const telegramWebhookSecret = String(telegramSetWebhook?.body?.secret_token ?? '');
  const telegramOutboundBefore = mockRequests.filter((request) => request.path.endsWith('/sendMessage')).length;
  const telegramValid = await fetch(`${BASE}/api/public/delivery/telegram/${telegramChannelKey}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': telegramWebhookSecret },
    body: JSON.stringify({
      update_id: 990002,
      message: { message_id: 2, text: 'hello from configured telegram', from: { id: 42, first_name: 'Test' }, chat: { id: 42 } },
    }),
  });
  const telegramValidData = await telegramValid.json() as any;
  const telegramOutbound = mockRequests.filter((request) => request.path.endsWith('/sendMessage')).at(-1);
  check(
    'Telegram delivery webhook with the valid secret sends the agent reply through the configured provider',
    telegramValid.status === 200 &&
      telegramValidData?.ok === true &&
      Boolean(telegramWebhookSecret) &&
      mockRequests.filter((request) => request.path.endsWith('/sendMessage')).length === telegramOutboundBefore + 1 &&
      /\/telegram\/bot111222:TESTTOKENabcdefghijklmnopqrstuv\/sendMessage$/.test(String(telegramOutbound?.path ?? '')) &&
      String(telegramOutbound?.body?.chat_id ?? '') === '42' &&
      /Configured reply about: hello from configured telegram/.test(String(telegramOutbound?.body?.text ?? '')),
    { status: telegramValid.status, body: telegramValidData, outbound: telegramOutbound?.body },
  );

  /* -------------------- 9b-2. Telegram voice duration limit ------------------ */

  section('Telegram voice message duration limits');
  const telegramDeployment = await lumo(
    'POST',
    '/api/deployments/telegram',
    { agentId, botToken: telegramToken },
    { session: alice },
  );
  const telegramDeploymentId = telegramDeployment.data?.id;
  const telegramDeploymentsList = await lumo('GET', `/api/deployments?agentId=${agentId}`, undefined, { session: alice });
  const telegramDeploymentRow = (telegramDeploymentsList.data?.deployments ?? []).find((row: any) => row.id === telegramDeploymentId);
  const telegramDeploymentSecret = telegramDeploymentRow?.config?.webhook_secret ?? telegramDeployment.data?.webhookSecret;
  async function postTelegramUpdate(update: any) {
    const response = await fetch(`${BASE}/api/public/telegram/${telegramDeploymentId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': String(telegramDeploymentSecret ?? '') },
      body: JSON.stringify(update),
    });
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: response.status, data, text };
  }
  check('Telegram deployment connects to the mocked Bot API for voice tests', telegramDeployment.status === 201 && Boolean(telegramDeploymentId) && Boolean(telegramDeploymentSecret), telegramDeployment.data);
  const telegramGetFilesBefore = mockRequests.filter((request) => request.path.endsWith('/getFile')).length;
  const telegramSttCallsBefore = mockRequests.filter((request) => request.path === '/stt').length;
  const telegramOverLimit = await postTelegramUpdate({
    update_id: 991001,
    message: {
      message_id: 1,
      from: { id: 42, first_name: 'Test' },
      chat: { id: 42, type: 'private' },
      voice: { file_id: 'voice-over-limit', duration: 6 },
    },
  });
  const telegramOverLimitMessage = mockRequests.filter((request) => request.path.endsWith('/sendMessage')).at(-1);
  check(
    'Telegram voice message over the configured duration limit is rejected before download or STT',
    telegramOverLimit.status === 200 &&
      telegramOverLimit.data?.handled === 'voice_stt' &&
      /Audio too long/.test(String(telegramOverLimitMessage?.body?.text ?? '')) &&
      /5 seconds/.test(String(telegramOverLimitMessage?.body?.text ?? '')) &&
      mockRequests.filter((request) => request.path.endsWith('/getFile')).length === telegramGetFilesBefore &&
      mockRequests.filter((request) => request.path === '/stt').length === telegramSttCallsBefore,
    { response: telegramOverLimit.data, sent: telegramOverLimitMessage?.body?.text },
  );
  const telegramAtLimit = await postTelegramUpdate({
    update_id: 991002,
    message: {
      message_id: 2,
      from: { id: 42, first_name: 'Test' },
      chat: { id: 42, type: 'private' },
      voice: { file_id: 'voice-at-limit', duration: 5 },
    },
  });
  check(
    'Telegram voice message at the configured duration limit proceeds to download and transcription',
    telegramAtLimit.status === 200 &&
      telegramAtLimit.data?.handled === 'voice_stt' &&
      mockRequests.filter((request) => request.path.endsWith('/getFile')).length === telegramGetFilesBefore + 1 &&
      mockRequests.filter((request) => request.path === '/stt').length === telegramSttCallsBefore + 1,
    { response: telegramAtLimit.data, getFiles: mockRequests.filter((request) => request.path.endsWith('/getFile')).length, sttCalls: mockRequests.filter((request) => request.path === '/stt').length },
  );

  /* ------------------- 9c. browser automation runtime ----------------------- */

  section('Browser automation runtime');
  const browserCreate = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'browser_automation',
      name: 'Alice Firefox Browser',
      adapter: 'playwright_local',
      config: { engine: 'firefox', headless: true, maxConcurrency: 1, maxDurationMs: 15000 },
    },
    { session: alice },
  );
  const browserProviderId = browserCreate.data?.id;
  const browserTest = await lumo('POST', `/api/configuration/providers/${browserProviderId}/test`, {}, { session: alice });
  check('browser provider launches the configured firefox engine in a real test', browserCreate.status === 201 && browserTest.status === 200 && browserTest.data?.ok === true && /firefox launched/i.test(browserTest.data?.message ?? ''), { create: browserCreate.data, test: browserTest.data });
  await lumo('PATCH', `/api/configuration/providers/${browserProviderId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${browserProviderId}/default`, {}, { session: alice });
  const browserHealthRes = await lumo('GET', '/api/browser/health?probe=1', undefined, { session: alice });
  check(
    'browser health uses the configured engine and limits instead of server environment defaults',
    browserHealthRes.status === 200 &&
      browserHealthRes.data?.status === 'available' &&
      browserHealthRes.data?.activeEngine === 'firefox' &&
      browserHealthRes.data?.runtime?.configured === true &&
      browserHealthRes.data?.runtime?.providerId === browserProviderId &&
      browserHealthRes.data?.runtime?.engine === 'firefox' &&
      browserHealthRes.data?.runtime?.headless === true &&
      browserHealthRes.data?.limits?.maxConcurrency === 1 &&
      browserHealthRes.data?.limits?.maxDurationMs === 15000,
    browserHealthRes.data,
  );
  const browserWorkflow = await lumo(
    'POST',
    '/api/workflows',
    {
      name: 'Configured browser workflow',
      triggerType: 'manual',
      isEnabled: false,
      steps: [
        {
          type: 'browser',
          name: 'Open mock page',
          config: { steps: [{ action: 'open_url', url: `${MOCK}/browser-test` }, { action: 'assert_title', expected: 'Config Browser Runtime' }] },
        },
      ],
    },
    { session: alice },
  );
  const browserWorkflowId = browserWorkflow.data?.id ?? browserWorkflow.data?.workflow?.id;
  const browserRun = await lumo('POST', `/api/workflows/${browserWorkflowId}/run`, {}, { session: alice });
  let browserExecution: any = null;
  const browserDeadline = Date.now() + 60_000;
  while (Date.now() < browserDeadline) {
    const list = await lumo('GET', '/api/workflows/executions', undefined, { session: alice });
    browserExecution = (list.data?.executions ?? []).find((row: any) => row.workflow_id === browserWorkflowId);
    if (browserExecution && browserExecution.status !== 'running' && browserExecution.status !== 'queued') break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  const browserLog = Array.isArray(browserExecution?.log) ? browserExecution.log : [];
  const browserEntry = browserLog.find((entry: any) => entry.type === 'browser');
  check(
    'browser workflow executes in the configured firefox runtime and reports that engine',
    browserWorkflow.status === 201 && (browserRun.status === 200 || browserRun.status === 202) && browserExecution?.status === 'success' && browserEntry?.engine === 'firefox' && !/chromium/i.test(String(browserEntry?.engine ?? '')),
    { create: browserWorkflow.status, run: browserRun.status, execution: browserExecution },
  );
  const limitProvider = await lumo(
    'POST',
    '/api/configuration/providers',
    {
      category: 'browser_automation',
      name: 'Alice Firefox Short Limit',
      adapter: 'playwright_local',
      config: { engine: 'firefox', headless: true, maxConcurrency: 1, maxDurationMs: 3000 },
    },
    { session: alice },
  );
  const limitProviderId = limitProvider.data?.id;
  const limitProviderTest = await lumo('POST', `/api/configuration/providers/${limitProviderId}/test`, {}, { session: alice });
  await lumo('PATCH', `/api/configuration/providers/${limitProviderId}`, { isActive: true }, { session: alice });
  await lumo('POST', `/api/configuration/providers/${limitProviderId}/default`, {}, { session: alice });
  const limitWorkflow = await lumo(
    'POST',
    '/api/workflows',
    {
      name: 'Configured browser duration limit',
      triggerType: 'manual',
      isEnabled: false,
      steps: [
        {
          type: 'browser',
          name: 'Exceed duration limit',
          config: {
            steps: [
              { action: 'open_url', url: `${MOCK}/browser-test` },
              { action: 'wait', timeoutMs: 3600 },
              { action: 'assert_title', expected: 'Config Browser Runtime' },
            ],
          },
        },
      ],
    },
    { session: alice },
  );
  const limitWorkflowId = limitWorkflow.data?.id ?? limitWorkflow.data?.workflow?.id;
  const limitRun = await lumo('POST', `/api/workflows/${limitWorkflowId}/run`, {}, { session: alice });
  let limitExecution: any = null;
  const limitDeadline = Date.now() + 30_000;
  while (Date.now() < limitDeadline) {
    const list = await lumo('GET', '/api/workflows/executions', undefined, { session: alice });
    limitExecution = (list.data?.executions ?? []).find((row: any) => row.workflow_id === limitWorkflowId);
    if (limitExecution && limitExecution.status !== 'running' && limitExecution.status !== 'queued') break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  check(
    'configured maxDurationMs stops a browser workflow at the configured limit',
    limitProvider.status === 201 && limitProviderTest.status === 200 && limitWorkflow.status === 201 && (limitRun.status === 200 || limitRun.status === 202) && limitExecution?.status !== 'success' && /exceeded the 3000ms limit/.test(JSON.stringify(limitExecution ?? {})),
    { execution: limitExecution },
  );

  /* -------------------------------- 10. audit ------------------------------- */

  section('Audit logging');
  const audit = await lumo('GET', '/api/orgs/current/audit?limit=200', undefined, { session: alice });
  const actions: string[] = (audit.data?.logs ?? []).map((log: any) => log.action);
  check('audit records create, test, update, default and delete actions', ['configuration.provider_created', 'configuration.provider_tested', 'configuration.provider_updated_requires_retest', 'configuration.default_selected', 'configuration.provider_deleted'].every((action) => actions.includes(action)), actions.filter((action) => action.startsWith('configuration.')));
  check('audit log contains no raw provider secrets', !audit.text.includes(sttSecretOld) && !audit.text.includes(sttSecretNew) && !audit.text.includes('tts-secret-value') && !audit.text.includes('smtp-password-secret') && !audit.text.includes('platform-stt-secret'));
}

main()
  .catch((error) => {
    failed += 1;
    failures.push('uncaught test error');
    console.error('\nUncaught test error:', error);
  })
  .finally(async () => {
    try {
      server?.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) {
      console.log('Failures:\n' + failures.map((name) => `- ${name}`).join('\n'));
    }
    process.exit(failed ? 1 : 0);
  });
