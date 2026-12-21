/**
 * Centralized multi-tenant runtime integration and security tests.
 *
 * Boots the real API against an isolated PGlite database, a mock
 * OpenAI-compatible provider, a separate customer-host HTTP server and a
 * webhook receiver. Covers client application registration, short-lived
 * runtime tokens, agent/conversation/tool/file isolation, credential
 * revocation and rotation, domain and origin checks, hosting handover without
 * agent migration, cross-host streaming, owner runtime console, usage and
 * append-only behaviour, and background/workflow/webhook tenant isolation.
 *
 * Run with: npm run test:runtime
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = process.cwd();
const API_PORT = 4700 + Math.floor(Math.random() * 120);
const MOCK_PORT = API_PORT + 160;
const HOST_PORT = API_PORT + 320;
const RECEIVER_PORT = API_PORT + 480;
const BASE = `http://127.0.0.1:${API_PORT}`;
const DATA_DIR = 'data/test-runtime';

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
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 500)}`}`);
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

/* ------------------------------- mock provider ------------------------------ */

const mockServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'mock-large', object: 'model' },
            { id: 'gpt-4o-mini', object: 'model' },
          ],
        }),
      );
      return;
    }
    if (req.url?.endsWith('/echo')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, received: body, server: 'mock-echo', headers: req.headers }));
      return;
    }
    if (req.url?.includes('/chat/completions')) {
      const messages: any[] = body.messages ?? [];
      const lastUser = [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
      const toolNames = (body.tools ?? []).map((tool: any) => tool.function?.name).filter(Boolean);
      const alreadyUsedTool = messages.some((message) => message.role === 'tool');

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

      const wantsTool = /lookup|order status|tool check/i.test(String(lastUser)) && !alreadyUsedTool;
      if (wantsTool && toolNames.length) {
        const toolName = toolNames[0];
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_runtime_1',
                    type: 'function',
                    function: { name: toolName, arguments: JSON.stringify({ q: 'order 42' }) },
                  },
                ],
              },
            },
          ],
        });
      } else {
        const text = alreadyUsedTool
          ? 'The tool answered successfully: order 42 is in transit.'
          : `Mock reply about: ${String(lastUser).slice(0, 120)}`;
        for (const word of text.split(' ')) {
          send({ choices: [{ delta: { content: `${word} ` } }] });
        }
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 24 } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
});

/* --------------------------- separate customer host -------------------------- */

const clientHostConfig: { clientId: string; clientSecret: string; domain: string } = {
  clientId: '',
  clientSecret: '',
  domain: '',
};

const clientHost = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><body><h1>Shop A - separately hosted storefront</h1></body></html>');
    return;
  }
  if (req.method === 'POST' && req.url === '/api/chat') {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const origin = `https://${clientHostConfig.domain}`;
          const tokenResponse = await fetch(`${BASE}/api/v2/auth/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: JSON.stringify({ clientId: clientHostConfig.clientId, clientSecret: clientHostConfig.clientSecret }),
          });
          const tokenText = await tokenResponse.text();
          if (!tokenResponse.ok) {
            res.writeHead(tokenResponse.status, { 'content-type': 'application/json', 'x-client-host': 'separate-hosting' });
            res.end(tokenText);
            return;
          }
          const tokenData = JSON.parse(tokenText);
          const upstream = await fetch(`${BASE}/api/v2/conversations/${body.conversationId}/messages`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokenData.accessToken}`,
              origin,
            },
            body: JSON.stringify({ message: body.message, stream: true }),
          });
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'text/event-stream',
            'cache-control': 'no-cache',
            'x-client-host': 'separate-hosting',
          });
          if (!upstream.body) {
            res.end(await upstream.text());
            return;
          }
          const reader = upstream.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
          res.end();
        } catch (error) {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json', 'x-client-host': 'separate-hosting' });
          }
          res.end(JSON.stringify({ error: String((error as Error).message) }));
        }
      })();
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

/* ------------------------------ webhook receiver ----------------------------- */

const receiverHits: { path: string; headers: http.IncomingHttpHeaders; body: string; parsed: any }[] = [];
const receiverServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    let parsed: any = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    receiverHits.push({ path: req.url ?? '', headers: req.headers, body, parsed });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ received: true }));
  });
});

/* --------------------------------- helpers --------------------------------- */

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
}

async function lumo(
  method: string,
  route: string,
  body?: unknown,
  options: { session?: Session; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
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
  return { status: response.status, data, text, response, headers: response.headers };
}

async function register(email: string, name: string, workspace: string): Promise<Session> {
  const response = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'supersecret1', name, workspaceName: workspace }),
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

async function runtime(
  method: string,
  route: string,
  token: string | null,
  body?: unknown,
  options: { origin?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  if (options.origin) headers.origin = options.origin;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}/api/v2${route}`, {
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
  return { status: response.status, data, text, headers: response.headers };
}

function parseSse(text: string): any[] {
  const events: any[] = [];
  for (const block of text.split('\n\n')) {
    const line = block.trim();
    if (!line.startsWith('data:')) continue;
    try {
      events.push(JSON.parse(line.slice(5).trim()));
    } catch {
      /* ignore malformed frame */
    }
  }
  return events;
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

async function poll<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 30000): Promise<T | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await fn();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

/* ---------------------------------- runner --------------------------------- */

let server: ChildProcess | null = null;

async function main() {
  const dataDir = path.join(ROOT, DATA_DIR);
  fs.rmSync(dataDir, { recursive: true, force: true });

  await new Promise<void>((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => clientHost.listen(HOST_PORT, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => receiverServer.listen(RECEIVER_PORT, '127.0.0.1', resolve));

  server = spawn('npx', ['tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATA_DIR,
      DATABASE_URL: '',
      DATABASE_URL_UNPOOLED: '',
      APP_URL: BASE,
      PLATFORM_OWNER_EMAIL: 'alice@acme.test',
      NODE_ENV: 'development',
      SSRF_ALLOW_PRIVATE: '1',
      JOBS_POLL_MS: '400',
      LOG_LEVEL: 'warn',
      RUNTIME_ACCESS_TOKEN_TTL_SECONDS: '900',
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
  check('API server boots with migration 033', health.status === 200 && health.data?.status === 'ok', health.data);

  /* ------------------------- existing authentication ----------------------- */

  section('Existing session authentication and platform owner security');
  const alice = await register('alice@acme.test', 'Alice Owner', 'Acme Robotics');
  const bob = await register('bob@beta.test', 'Bob Beta', 'Beta Labs');
  check('two tenant workspaces registered', Boolean(alice.orgId && bob.orgId) && alice.orgId !== bob.orgId);
  const aliceBootstrap = await lumo('POST', '/api/auth/dev/bootstrap-owner', {}, { session: alice });
  check('explicit platform owner bootstrap succeeds', aliceBootstrap.status === 200, aliceBootstrap.data);
  const aliceMe = await lumo('GET', '/api/auth/me', undefined, { session: alice });
  const bobMe = await lumo('GET', '/api/auth/me', undefined, { session: bob });
  check('platform owner flag set for alice', aliceMe.data?.user?.isPlatformOwner === true && aliceMe.data?.user?.isPlatformAdmin === true);
  check('bob has no platform privileges', bobMe.data?.user?.isPlatformAdmin === false && bobMe.data?.user?.isPlatformOwner === false);

  const noCsrf = await fetch(`${BASE}/api/orgs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: alice.cookie },
    body: JSON.stringify({ name: 'No CSRF' }),
  });
  check('session mutations without CSRF are rejected', noCsrf.status === 403, noCsrf.status);
  const bobAdmin = await lumo('GET', '/api/admin/runtime', undefined, { session: bob });
  check('non-admin tenant user cannot open owner runtime console', bobAdmin.status === 403, bobAdmin.status);
  const bobSettings = await lumo('PATCH', '/api/admin/settings', { general: { platformName: 'Hijack' } }, { session: bob });
  check('non-admin tenant user cannot change platform settings', bobSettings.status === 403, bobSettings.status);

  const logout = await lumo('POST', '/api/auth/logout', {}, { session: alice });
  check('existing session logout works', logout.status === 200, logout.data);
  const oldSessionMe = await lumo('GET', '/api/auth/me', undefined, { session: alice });
  check('logged-out session is no longer authenticated', !oldSessionMe.data?.user, oldSessionMe.data?.user);
  const loginResponse = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'alice@acme.test', password: 'supersecret1' }),
  });
  const loginData: any = await loginResponse.json();
  const loginCookies = loginResponse.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
  check('existing email/password login works with CSRF token', loginResponse.status === 200 && typeof loginData.csrfToken === 'string', loginData);
  if (loginCookies.length) alice.cookie = loginCookies.join('; ');
  alice.csrf = loginData.csrfToken;
  const reloginMe = await lumo('GET', '/api/auth/me', undefined, { session: alice });
  check('re-logged-in session works and keeps owner flag', reloginMe.status === 200 && reloginMe.data?.user?.isPlatformOwner === true);
  const stillAdmin = await lumo('GET', '/api/admin/runtime', undefined, { session: alice });
  check('platform owner can read runtime console', stillAdmin.status === 200 && Boolean(stillAdmin.data?.summary), stillAdmin.data);

  /* --------------------------------- setup --------------------------------- */

  section('Register client applications and credentials');
  const providerA = await lumo(
    'POST',
    '/api/providers',
    {
      name: 'Mock Provider A',
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
      apiKey: 'sk-test-runtime-a',
      models: [
        { modelId: 'gpt-4o-mini', displayName: 'GPT-4o mini' },
        { modelId: 'mock-large', displayName: 'Mock Large' },
      ],
    },
    { session: alice },
  );
  check('alice provider created', providerA.status === 201 && Boolean(providerA.data?.id), providerA.data);
  const providerAId = providerA.data.id;
  const agentA = await lumo(
    'POST',
    '/api/agents',
    {
      name: 'Support Bot A',
      description: 'Client A support agent',
      category: 'support',
      instructions: 'You are the support agent for Client A.',
      aiProviderId: providerAId,
      aiModel: 'gpt-4o-mini',
      memoryMode: 'conversation',
    },
    { session: alice },
  );
  const agentAId = agentA.data?.agent?.id;
  check('client A agent created', agentA.status === 201 && Boolean(agentAId), agentA.data);
  await lumo('POST', `/api/agents/${agentAId}/status`, { status: 'active' }, { session: alice });
  const toolA = await lumo(
    'POST',
    '/api/tools',
    {
      name: 'Echo A',
      description: 'Echo tool for client A',
      key: 'echo_a',
      method: 'POST',
      url: `http://127.0.0.1:${MOCK_PORT}/echo`,
      schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      requiresApproval: false,
    },
    { session: alice },
  );
  check('client A tool created', toolA.status === 201 && toolA.data?.key === 'echo_a', toolA.data);
  await lumo('PATCH', `/api/agents/${agentAId}`, { tools: [{ toolId: toolA.data.id }] }, { session: alice });

  const providerB = await lumo(
    'POST',
    '/api/providers',
    {
      name: 'Mock Provider B',
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
      apiKey: 'sk-test-runtime-b',
      models: [{ modelId: 'mock-large', displayName: 'Mock Large' }],
    },
    { session: bob },
  );
  const agentB = await lumo(
    'POST',
    '/api/agents',
    {
      name: 'Support Bot B',
      description: 'Client B support agent',
      category: 'support',
      instructions: 'You are the support agent for Client B.',
      aiProviderId: providerB.data.id,
      aiModel: 'mock-large',
      memoryMode: 'conversation',
    },
    { session: bob },
  );
  const agentBId = agentB.data?.agent?.id;
  check('client B agent created', agentB.status === 201 && Boolean(agentBId), agentB.data);
  await lumo('POST', `/api/agents/${agentBId}/status`, { status: 'active' }, { session: bob });
  const toolB = await lumo(
    'POST',
    '/api/tools',
    {
      name: 'Echo B',
      description: 'Echo tool for client B',
      key: 'echo_b',
      method: 'POST',
      url: `http://127.0.0.1:${MOCK_PORT}/echo`,
      schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      requiresApproval: false,
    },
    { session: bob },
  );
  await lumo('PATCH', `/api/agents/${agentBId}`, { tools: [{ toolId: toolB.data.id }] }, { session: bob });

  async function registerApp(session: Session, body: Record<string, unknown>) {
    return lumo('POST', '/api/applications', body, { session });
  }

  const appARes = await registerApp(alice, {
    name: 'Shop A',
    domain: 'shop-a.example.test',
    environment: 'development',
    agentIds: [agentAId],
  });
  const appA = appARes.data?.application;
  const credA = appARes.data?.credential;
  check('client A application registered with one-time secret', appARes.status === 201 && Boolean(appA?.id) && Boolean(credA?.clientId) && String(credA?.clientSecret).startsWith('lumo_app_'), appARes.data);
  check('registration hides permanent secret from application object', !JSON.stringify(appA).includes(String(credA?.clientSecret ?? 'never')));

  const appA2Res = await registerApp(alice, {
    name: 'Shop A2',
    domain: 'shop-a2.example.test',
    environment: 'staging',
    agentIds: [agentAId],
  });
  const appA2 = appA2Res.data?.application;
  const credA2 = appA2Res.data?.credential;
  check('second application in same workspace registered', appA2Res.status === 201 && appA2?.id !== appA?.id);

  const rotateAppRes = await registerApp(alice, {
    name: 'Rotate App',
    domain: 'rotate.example.test',
    agentIds: [agentAId],
  });
  const rotateApp = rotateAppRes.data?.application;
  const rotateCred = rotateAppRes.data?.credential;
  check('rotation test application registered', rotateAppRes.status === 201);

  const ownerAppRes = await registerApp(alice, {
    name: 'Owner Control App',
    domain: 'owner.example.test',
    agentIds: [agentAId],
  });
  const ownerApp = ownerAppRes.data?.application;
  const ownerCred = ownerAppRes.data?.credential;
  check('owner-control test application registered', ownerAppRes.status === 201);

  const bobAppRes = await registerApp(bob, {
    name: 'Shop B',
    domain: 'shop-b.example.test',
    environment: 'production',
    agentIds: [agentBId],
  });
  const appB = bobAppRes.data?.application;
  const credB = bobAppRes.data?.credential;
  check('client B application registered', bobAppRes.status === 201 && Boolean(credB?.clientId));

  const crossAgent = await registerApp(alice, {
    name: 'Cross Tenant Attempt',
    domain: 'cross.example.test',
    agentIds: [agentBId],
  });
  check('workspace cannot assign another tenant agent to an application', crossAgent.status === 400, crossAgent.data);

  const appList = await lumo('GET', '/api/applications', undefined, { session: alice });
  check('application list is tenant scoped and excludes secrets', appList.status === 200 && appList.data.applications?.some((row: any) => row.id === appA?.id) && !appList.data.applications?.some((row: any) => row.id === appB?.id) && !appList.text.includes(String(credA?.clientSecret)), appList.data?.applications?.map((row: any) => row.id));
  const appDetail = await lumo('GET', `/api/applications/${appA?.id}`, undefined, { session: alice });
  check('application detail excludes secret and secret hash', appDetail.status === 200 && !appDetail.text.includes(String(credA?.clientSecret)) && !appDetail.text.includes('secret_hash') && appDetail.data.credentials?.length === 1 && appDetail.data.credentials?.[0]?.status === 'active');
  const bobAppDetail = await lumo('GET', `/api/applications/${appA?.id}`, undefined, { session: bob });
  check('other tenant cannot read application detail', bobAppDetail.status === 404, bobAppDetail.status);

  const originA = 'https://shop-a.example.test';
  const originA2 = 'https://shop-a2.example.test';
  const originB = 'https://shop-b.example.test';
  const originRotate = 'https://rotate.example.test';
  const originOwner = 'https://owner.example.test';

  /* -------------------------- auth/domain checks --------------------------- */

  section('Short-lived runtime authentication and domain enforcement');
  const tokenA = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: credA.clientSecret }, { origin: originA });
  check('client A exchanges credentials for short-lived bearer token', tokenA.status === 200 && tokenA.data?.tokenType === 'Bearer' && Boolean(tokenA.data?.accessToken) && tokenA.data?.expiresIn > 0 && tokenA.data?.expiresIn <= 900 && tokenA.data?.apiVersion === 'v2' && tokenA.data?.application?.id === appA?.id, tokenA.data);
  const tokenATtl = Number(tokenA.data?.expiresIn ?? 0);
  check('access token has a short lifetime', tokenATtl > 0 && tokenATtl <= 900, tokenATtl);
  const bearerA = tokenA.data?.accessToken;

  const tokenB = await runtime('POST', '/auth/token', null, { clientId: credB.clientId, clientSecret: credB.clientSecret }, { origin: originB });
  check('client B exchanges credentials for its own token', tokenB.status === 200 && tokenB.data?.application?.id === appB?.id, tokenB.data);
  const bearerB = tokenB.data?.accessToken;

  const missingSecret = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: 'wrong-secret-value' }, { origin: originA });
  check('wrong client secret is rejected', missingSecret.status === 401, missingSecret.data);
  const noCreds = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: '' }, { origin: originA });
  check('missing client secret is rejected', noCreds.status === 401 || noCreds.status === 400, noCreds.status);

  const evilOrigin = 'https://evil.example';
  const evilExchange = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: credA.clientSecret }, { origin: evilOrigin });
  check('unauthorized origin cannot exchange application credentials', evilExchange.status === 403 && evilExchange.data?.error?.reason === 'origin_not_allowed', evilExchange.data);
  const evilReferer = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: credA.clientSecret }, { headers: { referer: 'https://evil.example/phish' } });
  check('unauthorized referer cannot exchange credentials', evilReferer.status === 403 && evilReferer.data?.error?.reason === 'origin_not_allowed', evilReferer.data);
  const evilSuffix = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: credA.clientSecret }, { origin: 'https://shop-a.example.test.evil.example' });
  check('suffix-spoofed domain cannot exchange credentials', evilSuffix.status === 403, evilSuffix.status);
  const evilPrefix = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: credA.clientSecret }, { origin: 'https://evilshop-a.example.test' });
  check('prefix-spoofed domain cannot exchange credentials', evilPrefix.status === 403, evilPrefix.status);
  const noAuth = await runtime('GET', '/agents', null, undefined, { origin: originA });
  check('runtime API requires a bearer token', noAuth.status === 401, noAuth.status);
  const evilTokenUse = await runtime('GET', '/agents', bearerA, undefined, { origin: evilOrigin });
  check('valid token from unauthorized origin is rejected', evilTokenUse.status === 403 && evilTokenUse.data?.error?.reason === 'origin_not_allowed', evilTokenUse.data);
  const evilTokenUseReferer = await runtime('GET', '/agents', bearerA, undefined, { headers: { referer: 'https://evil.example/page' } });
  check('valid token with unauthorized referer is rejected', evilTokenUseReferer.status === 403, evilTokenUseReferer.status);
  const forwardedSpoof = await runtime('GET', '/agents', bearerA, undefined, {
    origin: evilOrigin,
    headers: { 'x-forwarded-host': 'shop-a.example.test', 'x-forwarded-proto': 'https' },
  });
  check('spoofed forwarded host cannot bypass origin check', forwardedSpoof.status === 403, forwardedSpoof.status);
  const subdomainUse = await runtime('GET', '/agents', bearerA, undefined, { origin: 'https://app.shop-a.example.test' });
  check('registered subdomain is allowed', subdomainUse.status === 200, subdomainUse.status);
  const serverToServer = await runtime('GET', '/agents', bearerA);
  check('server-to-server call without origin still needs and accepts a valid token', serverToServer.status === 200, serverToServer.status);

  const [payloadPart, signaturePart] = String(bearerA).split('.');
  const forgedPayload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  forgedPayload.orgId = bob.orgId;
  forgedPayload.appId = appB.id;
  const tamperedToken = `${Buffer.from(JSON.stringify(forgedPayload)).toString('base64url')}.${signaturePart}`;
  const tamperedUse = await runtime('GET', '/agents', tamperedToken, undefined, { origin: originA });
  check('tampered token claims (tenant/application) are rejected', tamperedUse.status === 401, tamperedUse.data);
  const invalidToken = await runtime('GET', '/agents', 'not-a-real-token', undefined, { origin: originA });
  check('malformed token is rejected', invalidToken.status === 401, invalidToken.status);

  /* ------------------------- agents, chat, tools --------------------------- */

  section('Agent discovery and conversation isolation');
  const agentsForA = await runtime('GET', '/agents', bearerA, undefined, { origin: originA });
  const agentsForB = await runtime('GET', '/agents', bearerB, undefined, { origin: originB });
  check('client A discovers only its assigned agent', agentsForA.status === 200 && agentsForA.data.agents?.some((row: any) => row.id === agentAId) && !agentsForA.data.agents?.some((row: any) => row.id === agentBId), agentsForA.data);
  check('client B discovers only its assigned agent', agentsForB.status === 200 && agentsForB.data.agents?.some((row: any) => row.id === agentBId) && !agentsForB.data.agents?.some((row: any) => row.id === agentAId), agentsForB.data);
  const crossAgentRead = await runtime('GET', `/agents/${agentBId}`, bearerA, undefined, { origin: originA });
  check('client A cannot read client B agent', crossAgentRead.status === 404, crossAgentRead.status);
  const crossAgentConv = await runtime('POST', '/conversations', bearerA, { agentId: agentBId, title: 'Steal B' }, { origin: originA });
  check('client A cannot create a conversation for client B agent', crossAgentConv.status === 404, crossAgentConv.status);
  const spoofOrg = await runtime('GET', '/agents', bearerA, undefined, { origin: originA, headers: { 'x-org-id': bob.orgId, 'x-tenant-id': bob.orgId } });
  check('client-supplied tenant headers do not change authorization', spoofOrg.status === 200 && !spoofOrg.data.agents?.some((row: any) => row.id === agentBId), spoofOrg.data);

  const convARes = await runtime('POST', '/conversations', bearerA, { agentId: agentAId, title: 'Client A support' }, { origin: originA });
  const convA = convARes.data?.conversationId;
  check('client A creates its own conversation', convARes.status === 201 && Boolean(convA), convARes.data);
  const convBRes = await runtime('POST', '/conversations', bearerB, { agentId: agentBId, title: 'Client B support' }, { origin: originB });
  const convB = convBRes.data?.conversationId;
  check('client B creates its own conversation', convBRes.status === 201 && Boolean(convB), convBRes.data);

  const streamA = await runtime(
    'POST',
    `/conversations/${convA}/messages`,
    bearerA,
    { message: 'Please lookup order status for order 42' },
    { origin: originA },
  );
  const streamAEvents = parseSse(streamA.text);
  check('client A streaming chat returns event-stream', streamA.status === 200 && String(streamA.headers.get('content-type')).includes('text/event-stream'), { status: streamA.status, contentType: streamA.headers.get('content-type') });
  check('stream opens with conversation event and streams deltas', streamAEvents.some((event) => event.type === 'conversation' && event.conversationId === convA) && streamAEvents.some((event) => event.type === 'delta'), streamAEvents.map((event) => event.type));
  check('runtime chat executes the assigned agent tool', streamAEvents.some((event) => event.type === 'tool_start') && streamAEvents.some((event) => event.type === 'tool_result' && event.ok === true), streamAEvents.map((event) => event.type));
  check('stream records usage and ends cleanly', streamAEvents.some((event) => event.type === 'usage' && event.inputTokens > 0) && streamAEvents.some((event) => event.type === 'done') && streamAEvents.some((event) => event.type === 'end'), streamAEvents.map((event) => event.type));

  const nonStreamA = await runtime('POST', `/conversations/${convA}/messages`, bearerA, { message: 'Tell me about shipping', stream: false }, { origin: originA });
  check('non-streaming JSON chat works', nonStreamA.status === 200 && typeof nonStreamA.data?.reply === 'string' && /Mock reply|tool answered successfully/i.test(nonStreamA.data.reply) && nonStreamA.data?.usage?.inputTokens > 0, nonStreamA.data);
  const convARead = await runtime('GET', `/conversations/${convA}`, bearerA, undefined, { origin: originA });
  const messagesBeforeHandover = convARead.data?.messages?.length ?? 0;
  check('conversation history is persisted', convARead.status === 200 && messagesBeforeHandover >= 4, messagesBeforeHandover);
  const convAList = await runtime('GET', '/conversations', bearerA, undefined, { origin: originA });
  check('client A conversation list includes its conversation', convAList.status === 200 && convAList.data.conversations?.some((row: any) => row.id === convA));

  const crossConvGet = await runtime('GET', `/conversations/${convA}`, bearerB, undefined, { origin: originB });
  const crossConvMessages = await runtime('GET', `/conversations/${convA}/messages`, bearerB, undefined, { origin: originB });
  const crossConvPost = await runtime('POST', `/conversations/${convA}/messages`, bearerB, { message: 'Read A history', stream: false }, { origin: originB });
  check('client B cannot read client A conversation', crossConvGet.status === 404 && crossConvMessages.status === 404, { get: crossConvGet.status, messages: crossConvMessages.status });
  check('client B cannot post to client A conversation', crossConvPost.status === 404, crossConvPost.status);
  const bobConvList = await runtime('GET', '/conversations', bearerB, undefined, { origin: originB });
  check('client B conversation list excludes client A conversation', bobConvList.status === 200 && !bobConvList.data.conversations?.some((row: any) => row.id === convA) && bobConvList.data.conversations?.some((row: any) => row.id === convB));

  const tokenA2 = await runtime('POST', '/auth/token', null, { clientId: credA2.clientId, clientSecret: credA2.clientSecret }, { origin: originA2 });
  const bearerA2 = tokenA2.data?.accessToken;
  const sameTenantCrossApp = await runtime('GET', `/conversations/${convA}`, bearerA2, undefined, { origin: originA2 });
  const sameTenantList = await runtime('GET', '/conversations', bearerA2, undefined, { origin: originA2 });
  check('another application in the same workspace cannot read the conversation', sameTenantCrossApp.status === 404 && !sameTenantList.data.conversations?.some((row: any) => row.id === convA), { get: sameTenantCrossApp.status, list: sameTenantList.data?.conversations });

  section('Tool execution isolation');
  const toolACall = await runtime('POST', '/tools/echo_a/execute', bearerA, { agentId: agentAId, arguments: { q: 'hello' } }, { origin: originA });
  check('client A executes its assigned agent tool', toolACall.status === 200 && toolACall.data?.status === 'success' && (toolACall.data?.result?.data?.server === 'mock-echo' || toolACall.data?.result?.server === 'mock-echo'), toolACall.data);
  const crossToolByKey = await runtime('POST', '/tools/echo_b/execute', bearerA, { agentId: agentAId, arguments: { q: 'steal' } }, { origin: originA });
  check('client A cannot execute client B tool key on its own agent', crossToolByKey.status === 404 && crossToolByKey.data?.error?.reason === 'tool_not_available', crossToolByKey.data);
  const crossToolByAgent = await runtime('POST', '/tools/echo_b/execute', bearerA, { agentId: agentBId, arguments: { q: 'steal' } }, { origin: originA });
  check('client A cannot execute a tool on client B agent', crossToolByAgent.status === 404, crossToolByAgent.status);
  const crossToolB = await runtime('POST', '/tools/echo_a/execute', bearerB, { agentId: agentBId, arguments: { q: 'steal' } }, { origin: originB });
  const crossToolBAgent = await runtime('POST', '/tools/echo_a/execute', bearerB, { agentId: agentAId, arguments: { q: 'steal' } }, { origin: originB });
  check('client B cannot execute client A tool', crossToolB.status === 404 && crossToolBAgent.status === 404, { own: crossToolB.status, crossAgent: crossToolBAgent.status });
  const bobToolExecutions = await lumo('GET', '/api/tools/executions', undefined, { session: bob });
  check('client A tool execution does not appear in client B execution log', !JSON.stringify(bobToolExecutions.data).includes('echo_a'), bobToolExecutions.status);

  section('File and document processing isolation');
  const fileContent = Buffer.from('Refund policy: customers may return items within 30 days of purchase.').toString('base64');
  const uploadA = await runtime('POST', '/files', bearerA, { agentId: agentAId, name: 'refund-policy.txt', content: fileContent, encoding: 'base64', mimeType: 'text/plain' }, { origin: originA });
  const fileAId = uploadA.data?.file?.id;
  check('client A uploads a document for its assigned agent', uploadA.status === 202 && Boolean(fileAId) && uploadA.data?.file?.status === 'pending', uploadA.data);
  const fileReady = await poll(async () => {
    const res = await runtime('GET', `/files/${fileAId}`, bearerA, undefined, { origin: originA });
    return res.status === 200 && res.data?.file?.status === 'ready' ? res.data.file : null;
  }, 25000);
  check('runtime document is processed by the real knowledge pipeline', Boolean(fileReady) && fileReady.chunkCount > 0 && fileReady.agentCount >= 1, fileReady);
  const crossFileB = await runtime('GET', `/files/${fileAId}`, bearerB, undefined, { origin: originB });
  const crossFileA2 = await runtime('GET', `/files/${fileAId}`, bearerA2, undefined, { origin: originA2 });
  check('other tenant cannot read the file', crossFileB.status === 404, crossFileB.status);
  check('other application in same workspace cannot read the file', crossFileA2.status === 404, crossFileA2.status);
  const crossUploadAgentB = await runtime('POST', '/files', bearerA, { agentId: agentBId, name: 'steal.txt', content: Buffer.from('x').toString('base64'), encoding: 'base64' }, { origin: originA });
  check('client A cannot upload a file against client B agent', crossUploadAgentB.status === 404, crossUploadAgentB.status);

  section('Usage and status visibility');
  const usageA = await runtime('GET', '/usage', bearerA, undefined, { origin: originA });
  const byModelA = usageA.data?.byModel?.find((row: any) => row.model === 'gpt-4o-mini');
  check('client A usage reports API requests, tokens, tools and files', usageA.status === 200 && usageA.data?.application?.id === appA?.id && usageA.data?.apiRequests > 0 && usageA.data?.inputTokens > 0 && usageA.data?.outputTokens > 0 && usageA.data?.toolExecutions >= 2 && usageA.data?.fileProcessing >= 1 && usageA.data?.executionDurationMs >= 0, usageA.data);
  check('usage is separated by provider/model with estimated provider cost', Boolean(byModelA) && byModelA.provider === 'Mock Provider A' && byModelA.inputTokens > 0 && byModelA.outputTokens > 0 && byModelA.estimatedProviderCostUsd > 0, byModelA);
  const usageB = await runtime('GET', '/usage', bearerB, undefined, { origin: originB });
  check('client B usage is separate from client A', usageB.status === 200 && usageB.data?.application?.id === appB?.id && usageB.data?.inputTokens === 0 && usageB.data?.fileProcessing === 0, { appId: usageB.data?.application?.id, tokens: usageB.data?.inputTokens });
  const usageTamper = await runtime('POST', '/usage', bearerA, { inputTokens: 0, estimatedProviderCostUsd: 0 }, { origin: originA });
  const usageTamperPatch = await runtime('PATCH', '/usage', bearerA, { inputTokens: 0 }, { origin: originA });
  const usageAfterTamper = await runtime('GET', '/usage', bearerA, undefined, { origin: originA });
  check('client application cannot modify usage records through the runtime API', usageTamper.status === 404 && usageTamperPatch.status === 404 && usageAfterTamper.data?.inputTokens === usageA.data?.inputTokens && usageAfterTamper.data?.estimatedProviderCostUsd === usageA.data?.estimatedProviderCostUsd, { post: usageTamper.status, patch: usageTamperPatch.status });

  const statusA = await runtime('GET', '/status', bearerA, undefined, { origin: originA });
  check('runtime status endpoint reports application connectivity and agents', statusA.status === 200 && statusA.data?.apiVersion === 'v2' && statusA.data?.status === 'active' && statusA.data?.application?.id === appA?.id && statusA.data?.assignedAgents?.some((row: any) => row.id === agentAId) && statusA.data?.connectivity?.requests > 0, statusA.data);

  /* ---------------------- revocation and rotation -------------------------- */

  section('Credential revocation stops access immediately');
  const tempCredRes = await lumo('POST', `/api/applications/${appA.id}/credentials`, { label: 'Temporary server' }, { session: alice });
  const tempCred = tempCredRes.data?.credential;
  check('additional credential can be created and secret is shown once', tempCredRes.status === 201 && Boolean(tempCred?.clientSecret) && tempCred?.clientId !== credA.clientId, tempCredRes.data);
  const tempTokenRes = await runtime('POST', '/auth/token', null, { clientId: tempCred.clientId, clientSecret: tempCred.clientSecret }, { origin: originA });
  const tempBearer = tempTokenRes.data?.accessToken;
  const tempBefore = await runtime('GET', '/agents', tempBearer, undefined, { origin: originA });
  check('new credential token works before revocation', tempTokenRes.status === 200 && tempBefore.status === 200, { token: tempTokenRes.status, use: tempBefore.status });
  const tempRevoke = await lumo('POST', `/api/applications/${appA.id}/credentials/${tempCred.id}/revoke`, { reason: 'test_revoke' }, { session: alice });
  check('workspace can revoke a credential', tempRevoke.status === 200, tempRevoke.data);
  const tempAfter = await runtime('GET', '/agents', tempBearer, undefined, { origin: originA });
  check('revoked credential token stops working immediately', tempAfter.status === 401 && tempAfter.data?.error?.reason === 'credential_revoked', tempAfter.data);
  const tempExchangeAfter = await runtime('POST', '/auth/token', null, { clientId: tempCred.clientId, clientSecret: tempCred.clientSecret }, { origin: originA });
  check('revoked credential cannot exchange for a new token', tempExchangeAfter.status === 401 && tempExchangeAfter.data?.error?.reason === 'credential_revoked', tempExchangeAfter.data);
  const mainStillWorks = await runtime('GET', '/agents', bearerA, undefined, { origin: originA });
  check('revoking one credential leaves the other active credential working', mainStillWorks.status === 200, mainStillWorks.status);

  section('Credential rotation invalidates old credentials');
  const rotateOldTokenRes = await runtime('POST', '/auth/token', null, { clientId: rotateCred.clientId, clientSecret: rotateCred.clientSecret }, { origin: originRotate });
  const rotateOldBearer = rotateOldTokenRes.data?.accessToken;
  const rotateOldBefore = await runtime('GET', '/agents', rotateOldBearer, undefined, { origin: originRotate });
  check('pre-rotation token works', rotateOldTokenRes.status === 200 && rotateOldBefore.status === 200);
  const rotateRes = await lumo('POST', `/api/applications/${rotateApp.id}/credentials/rotate`, { label: 'Rotated' }, { session: alice });
  const rotateNewCred = rotateRes.data?.credential;
  check('credential rotation returns a new one-time secret', rotateRes.status === 200 && Boolean(rotateNewCred?.clientSecret) && rotateNewCred?.clientId !== rotateCred.clientId && (rotateRes.data?.revokedCredentials ?? 0) >= 1, rotateRes.data);
  const rotateOldTokenAfter = await runtime('GET', '/agents', rotateOldBearer, undefined, { origin: originRotate });
  const rotateOldSecretAfter = await runtime('POST', '/auth/token', null, { clientId: rotateCred.clientId, clientSecret: rotateCred.clientSecret }, { origin: originRotate });
  check('old token is invalid immediately after rotation', rotateOldTokenAfter.status === 401 && rotateOldTokenAfter.data?.error?.reason === 'credential_revoked', rotateOldTokenAfter.data);
  check('old secret cannot exchange after rotation', rotateOldSecretAfter.status === 401 && rotateOldSecretAfter.data?.error?.reason === 'credential_revoked', rotateOldSecretAfter.data);
  const rotateNewTokenRes = await runtime('POST', '/auth/token', null, { clientId: rotateNewCred.clientId, clientSecret: rotateNewCred.clientSecret }, { origin: originRotate });
  const rotateNewBearer = rotateNewTokenRes.data?.accessToken;
  const rotateNewUse = await runtime('GET', '/agents', rotateNewBearer, undefined, { origin: originRotate });
  check('new credential and token work after rotation', rotateNewTokenRes.status === 200 && rotateNewUse.status === 200, { token: rotateNewTokenRes.status, use: rotateNewUse.status });

  /* ------------------------ suspend and owner revoke ----------------------- */

  section('Suspension and platform owner revocation');
  const ownerTokenRes = await runtime('POST', '/auth/token', null, { clientId: ownerCred.clientId, clientSecret: ownerCred.clientSecret }, { origin: originOwner });
  const ownerBearer = ownerTokenRes.data?.accessToken;
  check('owner-control application token works initially', ownerTokenRes.status === 200);
  const suspendRes = await lumo('PATCH', `/api/applications/${ownerApp.id}`, { status: 'suspended' }, { session: alice });
  check('workspace can suspend an application', suspendRes.status === 200 && suspendRes.data?.application?.status === 'suspended', suspendRes.data);
  const suspendedTokenUse = await runtime('GET', '/agents', ownerBearer, undefined, { origin: originOwner });
  check('suspended application immediately loses runtime access', suspendedTokenUse.status === 403 && suspendedTokenUse.data?.error?.reason === 'application_suspended', suspendedTokenUse.data);
  const suspendedExchange = await runtime('POST', '/auth/token', null, { clientId: ownerCred.clientId, clientSecret: ownerCred.clientSecret }, { origin: originOwner });
  check('suspended application cannot exchange credentials', suspendedExchange.status === 403, suspendedExchange.status);
  const runtimeWhileSuspended = await lumo('GET', '/api/admin/runtime', undefined, { session: alice });
  check('owner console reports suspended application', runtimeWhileSuspended.status === 200 && runtimeWhileSuspended.data?.summary?.suspended_applications >= 1 && runtimeWhileSuspended.data.applications?.some((row: any) => row.id === ownerApp.id && row.status === 'suspended'), runtimeWhileSuspended.data?.summary);
  await lumo('PATCH', `/api/applications/${ownerApp.id}`, { status: 'active' }, { session: alice });
  const resumedUse = await runtime('GET', '/agents', ownerBearer, undefined, { origin: originOwner });
  check('resumed application token works again', resumedUse.status === 200, resumedUse.status);
  const platformRevoke = await lumo('POST', `/api/admin/runtime/applications/${ownerApp.id}/revoke`, { reason: 'test platform revocation' }, { session: alice });
  check('platform owner can revoke application access', platformRevoke.status === 200 && (platformRevoke.data?.revokedCredentials ?? 0) >= 1, platformRevoke.data);
  const revokedTokenUse = await runtime('GET', '/agents', ownerBearer, undefined, { origin: originOwner });
  const revokedExchange = await runtime('POST', '/auth/token', null, { clientId: ownerCred.clientId, clientSecret: ownerCred.clientSecret }, { origin: originOwner });
  check('platform-revoked application token stops immediately', revokedTokenUse.status === 401 || revokedTokenUse.status === 403, revokedTokenUse.data);
  check('platform-revoked application cannot exchange credentials', revokedExchange.status === 401 || revokedExchange.status === 403, revokedExchange.status);
  const agentStillThere = await lumo('GET', `/api/agents/${agentAId}`, undefined, { session: alice });
  const appStillThere = await lumo('GET', `/api/applications/${ownerApp.id}`, undefined, { session: alice });
  check('revoking an application does not delete the tenant or its agent', agentStillThere.status === 200 && agentStillThere.data?.agent?.id === agentAId && appStillThere.status === 200 && appStillThere.data?.application?.status === 'revoked', { agent: agentStillThere.status, app: appStillThere.status });

  /* ------------------------ hosting handover/streaming --------------------- */

  section('Independent client hosting and streaming across environments');
  const hostPage = await fetch(`http://127.0.0.1:${HOST_PORT}/`);
  check('separate customer host serves the client application', hostPage.status === 200 && (await hostPage.text()).includes('separately hosted storefront'));

  clientHostConfig.clientId = credA.clientId;
  clientHostConfig.clientSecret = credA.clientSecret;
  clientHostConfig.domain = 'shop-a.example.test';
  const devHostStreamRes = await fetch(`http://127.0.0.1:${HOST_PORT}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: convA, message: 'Please lookup order status for order 99' }),
  });
  const devHostStreamText = await devHostStreamRes.text();
  const devHostEvents = parseSse(devHostStreamText);
  check('streaming works through a separately hosted client application on Lumo development hosting', devHostStreamRes.status === 200 && devHostStreamRes.headers.get('x-client-host') === 'separate-hosting' && String(devHostStreamRes.headers.get('content-type')).includes('text/event-stream') && devHostEvents.some((event) => event.type === 'delta') && devHostEvents.some((event) => event.type === 'done') && devHostEvents.some((event) => event.type === 'end'), { status: devHostStreamRes.status, events: devHostEvents.map((event) => event.type), text: devHostStreamText.slice(0, 300) });

  const handoverRes = await lumo(
    'POST',
    `/api/applications/${appA.id}/handover`,
    { domain: 'shop.customer-hostinger.example', environment: 'production', rotateCredential: true, notes: 'Moved from Lumo dev hosting to Hostinger' },
    { session: alice },
  );
  const handoverCred = handoverRes.data?.credential;
  const manifest = handoverRes.data?.manifest;
  check('hosting handover configures production domain and returns manifest', handoverRes.status === 200 && handoverRes.data?.application?.domain === 'shop.customer-hostinger.example' && handoverRes.data?.application?.environment === 'production' && String(manifest?.runtimeApiBaseUrl ?? '').endsWith('/api/v2') && Array.isArray(manifest?.assignedAgentIds) && manifest.assignedAgentIds.includes(agentAId), handoverRes.data);
  check('handover rotates credential and keeps the same assigned agent', Boolean(handoverCred?.clientSecret) && handoverRes.data?.application?.agents?.some((row: any) => row.id === agentAId && row.name === 'Support Bot A'), handoverCred ? 'secret returned' : handoverRes.data);
  check('handover manifest states agent, memory, integrations and database are not migrated', /not migrated/i.test(String(manifest?.note ?? '')), manifest);

  const oldTokenAfterHandover = await runtime('GET', '/agents', bearerA, undefined, { origin: originA });
  const oldSecretAfterHandover = await runtime('POST', '/auth/token', null, { clientId: credA.clientId, clientSecret: credA.clientSecret }, { origin: 'https://shop.customer-hostinger.example' });
  check('handover invalidates old token', oldTokenAfterHandover.status === 401, oldTokenAfterHandover.data);
  check('handover invalidates old credential secret', oldSecretAfterHandover.status === 401, oldSecretAfterHandover.data);

  const newOrigin = 'https://shop.customer-hostinger.example';
  const oldOriginNewCred = await runtime('POST', '/auth/token', null, { clientId: handoverCred.clientId, clientSecret: handoverCred.clientSecret }, { origin: originA });
  check('new credential is still bound to the new production domain', oldOriginNewCred.status === 403 && oldOriginNewCred.data?.error?.reason === 'origin_not_allowed', oldOriginNewCred.data);
  const prodTokenRes = await runtime('POST', '/auth/token', null, { clientId: handoverCred.clientId, clientSecret: handoverCred.clientSecret }, { origin: newOrigin });
  const prodBearer = prodTokenRes.data?.accessToken;
  check('new production credential exchanges for a token from the new domain', prodTokenRes.status === 200 && prodTokenRes.data?.application?.domain === 'shop.customer-hostinger.example' && prodTokenRes.data?.application?.environment === 'production', prodTokenRes.data);
  const prodAgents = await runtime('GET', '/agents', prodBearer, undefined, { origin: newOrigin });
  check('migrated application still uses the exact same agent', prodAgents.status === 200 && prodAgents.data.agents?.length === 1 && prodAgents.data.agents?.[0]?.id === agentAId && prodAgents.data.agents?.[0]?.name === 'Support Bot A', prodAgents.data);
  const prodHistory = await runtime('GET', `/conversations/${convA}`, prodBearer, undefined, { origin: newOrigin });
  check('migrated application keeps the same conversation history', prodHistory.status === 200 && prodHistory.data?.conversation?.id === convA && (prodHistory.data?.messages?.length ?? 0) >= messagesBeforeHandover && prodHistory.data?.conversation?.agentId === agentAId, { messages: prodHistory.data?.messages?.length, before: messagesBeforeHandover });
  const prodNewConv = await runtime('POST', '/conversations', prodBearer, { agentId: agentAId, title: 'After moving host' }, { origin: newOrigin });
  const prodNewConvId = prodNewConv.data?.conversationId;
  const prodChat = await runtime('POST', `/conversations/${prodNewConvId}/messages`, prodBearer, { message: 'Please lookup order status after moving host' }, { origin: newOrigin });
  const prodChatEvents = parseSse(prodChat.text);
  check('same agent, memory and tools continue to work after hosting handover', prodNewConv.status === 201 && prodChat.status === 200 && prodChatEvents.some((event) => event.type === 'tool_result' && event.ok === true) && prodChatEvents.some((event) => event.type === 'done'), { conv: prodNewConv.status, events: prodChatEvents.map((event) => event.type) });
  const detailAfterHandover = await lumo('GET', `/api/applications/${appA.id}`, undefined, { session: alice });
  check('hosting history records the domain and environment change', detailAfterHandover.status === 200 && detailAfterHandover.data.hostingEvents?.some((event: any) => event.fromDomain === 'shop-a.example.test' && event.toDomain === 'shop.customer-hostinger.example' && event.toEnvironment === 'production'), detailAfterHandover.data.hostingEvents);

  clientHostConfig.clientId = handoverCred.clientId;
  clientHostConfig.clientSecret = handoverCred.clientSecret;
  clientHostConfig.domain = 'shop.customer-hostinger.example';
  const prodHostStreamRes = await fetch(`http://127.0.0.1:${HOST_PORT}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: convA, message: 'Stream after moving to customer hosting' }),
  });
  const prodHostStreamText = await prodHostStreamRes.text();
  const prodHostEvents = parseSse(prodHostStreamText);
  check('streaming works from separate customer hosting with production credentials and domain', prodHostStreamRes.status === 200 && prodHostStreamRes.headers.get('x-client-host') === 'separate-hosting' && prodHostEvents.some((event) => event.type === 'conversation' && event.conversationId === convA) && prodHostEvents.some((event) => event.type === 'delta') && prodHostEvents.some((event) => event.type === 'done') && prodHostEvents.some((event) => event.type === 'end'), { status: prodHostStreamRes.status, events: prodHostEvents.map((event) => event.type), text: prodHostStreamText.slice(0, 300) });

  /* -------------------- webhooks and background isolation ------------------ */

  section('Webhooks and background workflow executions preserve tenant isolation');
  const hookA = await lumo('POST', '/api/webhooks', { name: 'Alice runtime events', url: `http://127.0.0.1:${RECEIVER_PORT}/hook-a`, events: [] }, { session: alice });
  const hookB = await lumo('POST', '/api/webhooks', { name: 'Bob runtime events', url: `http://127.0.0.1:${RECEIVER_PORT}/hook-b`, events: [] }, { session: bob });
  check('alice and bob each create their own webhook endpoint', hookA.status === 201 && hookB.status === 201, { a: hookA.status, b: hookB.status });
  const hookAId = hookA.data?.endpoint?.id;
  const hookBId = hookB.data?.endpoint?.id;

  const workflowA = await lumo(
    'POST',
    '/api/workflows',
    {
      name: 'Alice background workflow',
      triggerType: 'manual',
      isEnabled: true,
      steps: [{ type: 'agent', name: 'run A', config: { agentId: agentAId, prompt: 'Background job for client A' } }],
    },
    { session: alice },
  );
  const workflowB = await lumo(
    'POST',
    '/api/workflows',
    {
      name: 'Bob background workflow',
      triggerType: 'manual',
      isEnabled: true,
      steps: [{ type: 'agent', name: 'run B', config: { agentId: agentBId, prompt: 'Background job for client B' } }],
    },
    { session: bob },
  );
  check('tenant workflows configured', workflowA.status === 201 && workflowB.status === 201, { a: workflowA.status, b: workflowB.status });
  const runA = await lumo('POST', `/api/workflows/${workflowA.data.id}/run`, { input: {} }, { session: alice });
  const runB = await lumo('POST', `/api/workflows/${workflowB.data.id}/run`, { input: {} }, { session: bob });
  check('background workflow jobs queued', runA.status === 202 && runA.data?.queued === true && runB.status === 202 && runB.data?.queued === true, { a: runA.data, b: runB.data });

  const execA = await poll(async () => {
    const list = await lumo('GET', `/api/workflows/executions?workflowId=${workflowA.data.id}`, undefined, { session: alice });
    return (list.data?.executions ?? []).find((row: any) => row.status === 'success') ?? null;
  }, 25000);
  const execB = await poll(async () => {
    const list = await lumo('GET', `/api/workflows/executions?workflowId=${workflowB.data.id}`, undefined, { session: bob });
    return (list.data?.executions ?? []).find((row: any) => row.status === 'success') ?? null;
  }, 25000);
  check('background workflows execute successfully for both tenants', Boolean(execA?.id) && Boolean(execB?.id), { a: execA, b: execB });
  const crossExecAforB = await lumo('GET', `/api/workflows/executions/${execA?.id}`, undefined, { session: bob });
  const crossExecBforA = await lumo('GET', `/api/workflows/executions/${execB?.id}`, undefined, { session: alice });
  check('tenants cannot read each other background workflow executions', crossExecAforB.status === 404 && crossExecBforA.status === 404, { aForB: crossExecAforB.status, bForA: crossExecBforA.status });

  const hookAHit = await poll(async () => {
    const hits = receiverHits.filter((hit) => hit.path === '/hook-a');
    return hits.find((hit) => hit.parsed?.data?.agentId === agentAId || hit.parsed?.type === 'conversation.created') ?? null;
  }, 25000);
  const hookBHit = await poll(async () => {
    const hits = receiverHits.filter((hit) => hit.path === '/hook-b');
    return hits.find((hit) => hit.parsed?.data?.agentId === agentBId || hit.parsed?.type === 'conversation.created') ?? null;
  }, 25000);
  check('outbound webhooks deliver real events to each tenant receiver', Boolean(hookAHit) && Boolean(hookBHit), { hits: receiverHits.map((hit) => ({ path: hit.path, type: hit.parsed?.type, agentId: hit.parsed?.data?.agentId })) });
  const hitsA = receiverHits.filter((hit) => hit.path === '/hook-a');
  const hitsB = receiverHits.filter((hit) => hit.path === '/hook-b');
  check('alice webhook receiver never receives bob agent payloads', hitsA.length > 0 && hitsA.every((hit) => !hit.body.includes(String(agentBId))), hitsA.map((hit) => hit.body.slice(0, 200)));
  check('bob webhook receiver never receives alice agent payloads', hitsB.length > 0 && hitsB.every((hit) => !hit.body.includes(String(agentAId))), hitsB.map((hit) => hit.body.slice(0, 200)));
  const deliveriesA = await lumo('GET', '/api/webhooks/deliveries?status=all&limit=100', undefined, { session: alice });
  const deliveriesB = await lumo('GET', '/api/webhooks/deliveries?status=all&limit=100', undefined, { session: bob });
  check('webhook delivery history is tenant scoped', deliveriesA.status === 200 && deliveriesB.status === 200 && deliveriesA.data.deliveries?.length > 0 && deliveriesA.data.deliveries?.every((row: any) => row.endpointId === hookAId) && deliveriesB.data.deliveries?.length > 0 && deliveriesB.data.deliveries?.every((row: any) => row.endpointId === hookBId), { a: deliveriesA.data.deliveries?.map((row: any) => row.endpointId), b: deliveriesB.data.deliveries?.map((row: any) => row.endpointId) });

  /* ------------------------- rate limit and owner ------------------------- */

  section('Rate-limit events and owner runtime console');
  let rateLimited = 0;
  for (let i = 0; i < 64; i += 1) {
    const probe = await runtime('POST', '/auth/token', null, { clientId: 'app_rate_limit_probe', clientSecret: 'invalid-secret-value' }, { origin: 'https://probe.example' });
    if (probe.status === 429) rateLimited += 1;
  }
  check('token endpoint rate limiter returns 429 after the limit', rateLimited >= 1, rateLimited);

  const ownerOverview = await poll(async () => {
    const res = await lumo('GET', '/api/admin/runtime', undefined, { session: alice });
    const s = res.data?.summary;
    if (!s) return null;
    if (Number(s.rate_limit_events ?? 0) < 1 || Number(s.token_exchanges ?? 0) < 1 || Number(s.auth_failures ?? 0) < 1) return null;
    return res.data;
  }, 20000);
  check('owner runtime overview loads with recorded failures, auth failures and rate limits', Boolean(ownerOverview), ownerOverview?.summary);

  if (ownerOverview) {
    const s = ownerOverview.summary;
    check('owner console shows active tenants and registered apps', Number(s.active_tenants) >= 2 && Number(s.applications) >= 5 && Number(s.agent_assignments) >= 5, s);
    check('owner console shows request volume and connectivity', Number(s.total_requests) > 0 && Number(s.requests_24h) > 0 && Number(s.requests_7d) > 0 && Boolean(s.last_request_at) && Number(s.token_exchanges) > 0, s);
    check('owner console shows failed requests, auth failures and rate-limit events', Number(s.failed_requests) > 0 && Number(s.auth_failures) > 0 && Number(s.rate_limit_events) > 0, s);
    check('owner console shows revoked applications', Number(s.revoked_applications) >= 1, s);
    check('owner console shows AI usage, tools, files and estimated cost', Number(s.input_tokens_month) > 0 && Number(s.output_tokens_month) > 0 && Number(s.tool_executions_month) > 0 && Number(s.file_processing_month) > 0 && Number(s.estimated_cost_month) > 0, s);
    const rowA = ownerOverview.applications?.find((row: any) => row.id === appA.id);
    check('owner console lists app-agent assignment and migrated domain', Boolean(rowA) && rowA.domain === 'shop.customer-hostinger.example' && rowA.environment === 'production' && rowA.agents?.some((agent: any) => agent.id === agentAId) && rowA.request_count > 0 && Number(rowA.tokens_month) > 0 && Number(rowA.cost_month) > 0, rowA);
    const revokedRow = ownerOverview.applications?.find((row: any) => row.id === ownerApp.id);
    check('owner console marks platform-revoked application as revoked', revokedRow?.status === 'revoked', revokedRow);
    check('owner console exposes credential rotation history', ownerOverview.credentialHistory?.some((row: any) => row.action === 'rotated' && row.application_id === rotateApp.id) && ownerOverview.credentialHistory?.some((row: any) => row.action === 'rotated_out' && row.application_id === appA.id) && ownerOverview.credentialHistory?.some((row: any) => row.action === 'revoked' && row.client_id === tempCred.clientId), ownerOverview.credentialHistory?.map((row: any) => ({ action: row.action, app: row.application_name })));
    check('owner console does not leak any application secret', !JSON.stringify(ownerOverview).includes(String(handoverCred?.clientSecret ?? 'never')) && !JSON.stringify(ownerOverview).includes(String(credB?.clientSecret ?? 'never')) && !JSON.stringify(ownerOverview).includes('secret_hash'));
    check('owner console recent failures include auth and rate-limit events', ownerOverview.recentFailed?.some((row: any) => row.status_code === 429 && row.error_code === 'rate_limited') && ownerOverview.recentFailed?.some((row: any) => row.status_code === 401 || row.status_code === 403), ownerOverview.recentFailed?.map((row: any) => ({ status: row.status_code, code: row.error_code })));
    check('owner console reports usage by provider and model', ownerOverview.byProviderModel?.some((row: any) => row.provider === 'Mock Provider A' && row.model === 'gpt-4o-mini' && Number(row.estimated_cost_usd) > 0), ownerOverview.byProviderModel);
    check('owner console includes 14-day request series', Array.isArray(ownerOverview.daily) && ownerOverview.daily.length === 14, ownerOverview.daily?.length);
  }

  const finalBobAdmin = await lumo('GET', '/api/admin/runtime', undefined, { session: bob });
  const finalAliceAdmin = await lumo('GET', '/api/admin/runtime', undefined, { session: alice });
  const finalAliceMe = await lumo('GET', '/api/auth/me', undefined, { session: alice });
  check('existing owner security remains after runtime work', finalBobAdmin.status === 403 && finalAliceAdmin.status === 200 && finalAliceMe.data?.user?.isPlatformOwner === true, { bob: finalBobAdmin.status, alice: finalAliceAdmin.status });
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
    await new Promise<void>((resolve) => clientHost.close(() => resolve()));
    await new Promise<void>((resolve) => receiverServer.close(() => resolve()));
    console.log(`\n${passed} passed, ${failed} failed`);
    if (failed) {
      console.log('Failures:\n' + failures.map((name) => `- ${name}`).join('\n'));
    }
    process.exit(failed ? 1 : 0);
  });
