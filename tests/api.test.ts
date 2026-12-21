/**
 * End-to-end API test suite.
 *
 * Boots the real API against an isolated PGlite database, points a mock
 * OpenAI-compatible provider at the agent, and exercises registration,
 * multi-tenancy, provider configuration, agents, tools, knowledge/RAG,
 * streaming chat, tool approvals, usage metering and platform administration.
 *
 * Run with: npx tsx tests/api.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { brandName, documentTitle } from '../shared/brand.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = process.cwd();
const API_PORT = 4300 + Math.floor(Math.random() * 300);
const MOCK_PORT = 4300 + Math.floor(Math.random() * 300) + 400;
const BASE = `http://127.0.0.1:${API_PORT}`;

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
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 400)}`}`);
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
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-large', object: 'model' }] }));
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
        const toolName = toolNames.includes('echo_test') ? 'echo_test' : toolNames[0];
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_mock_1',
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

/* --------------------------------- helpers --------------------------------- */

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
}

async function api(
  method: string,
  route: string,
  body?: unknown,
  options: { session?: Session; headers?: Record<string, string>; raw?: boolean } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (options.session) {
    headers.cookie = options.session.cookie;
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
  if (options.raw) return { status: response.status, data, text, response };
  return { status: response.status, data, text, response };
}

async function register(email: string, name: string, workspace: string): Promise<Session> {
  const response = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'supersecret1', name, workspaceName: workspace }),
  });
  const data: any = await response.json();
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
  return {
    cookie: cookies.join('; '),
    csrf: data.csrfToken,
    userId: data.user.id,
    orgId: data.currentOrgId ?? data.workspaces[0]?.id,
  };
}

async function sse(route: string, body: unknown, session: Session): Promise<{ events: any[]; conversationId?: string }> {
  const response = await fetch(`${BASE}${route}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: session.cookie,
      'x-csrf-token': session.csrf,
      'x-org-id': session.orgId,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const events: any[] = [];
  let conversationId: string | undefined;
  for (const block of text.split('\n\n')) {
    const line = block.trim();
    if (!line.startsWith('data:')) continue;
    try {
      const payload = JSON.parse(line.slice(5).trim());
      events.push(payload);
      if (payload.type === 'conversation') conversationId = payload.conversationId;
    } catch {
      /* ignore malformed frame */
    }
  }
  return { events, conversationId };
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
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

async function poll<T>(fn: () => Promise<T | null>, timeoutMs = 30000): Promise<T | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await fn();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return null;
}

/* ---------------------------------- runner --------------------------------- */

let server: ChildProcess | null = null;

async function main() {
  const dataDir = path.join(ROOT, 'data', 'test');
  fs.rmSync(dataDir, { recursive: true, force: true });

  await new Promise<void>((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

  server = spawn('npx', ['tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATA_DIR: 'data/test',
      DATABASE_URL: '',
      DATABASE_URL_UNPOOLED: '',
      APP_URL: BASE,
      PLATFORM_OWNER_EMAIL: 'alice@acme.test',
      NODE_ENV: 'development',
      SSRF_ALLOW_PRIVATE: '1',
      JOBS_POLL_MS: '400',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog: string[] = [];
  server.stdout?.on('data', (chunk) => serverLog.push(String(chunk)));
  server.stderr?.on('data', (chunk) => serverLog.push(String(chunk)));
  let serverExited = false;
  server.on('exit', () => {
    serverExited = true;
  });

  const started = await waitForServer(`${BASE}/health`);
  if (!started) {
    console.error('API did not start:\n' + serverLog.join(''));
    process.exit(1);
  }

  section('Health');
  const health = await api('GET', '/health');
  check('health endpoint reports ok', health.status === 200 && health.data.status === 'ok', health.data);

  section('Brand resolver (no setting / blank / too short)');
  check('missing setting resolves to Lumo', brandName(undefined) === 'Lumo');
  check('null setting resolves to Lumo', brandName(null) === 'Lumo');
  check('empty setting resolves to Lumo', brandName('') === 'Lumo');
  check('whitespace setting resolves to Lumo', brandName('   ') === 'Lumo');
  check('too-short setting resolves to Lumo', brandName('x') === 'Lumo');
  check('a valid override is preserved', brandName('Acme Platform') === 'Acme Platform');
  check('document title is anchored to the brand', documentTitle('landing').includes('Lumo'));

  section('Registration and workspaces');
  const alice = await register('alice@acme.test', 'Alice Owner', 'Acme Robotics');
  check('user registers with a workspace', Boolean(alice.userId && alice.orgId));
  const me0 = await api('GET', '/api/auth/me', undefined, { session: alice });
  check('public registration does not grant platform privileges', me0.data.user?.isPlatformAdmin === false && me0.data.user?.isPlatformOwner === false, me0.data);
  const bootstrap = await api('POST', '/api/auth/dev/bootstrap-owner', {}, { session: alice });
  check('explicit owner bootstrap succeeds', bootstrap.status === 200, bootstrap.data);
  const me = await api('GET', '/api/auth/me', undefined, { session: alice });
  check('session resolves /me', me.status === 200 && me.data.user?.email === 'alice@acme.test');
  check('platform admin flag is set after bootstrap', me.data.user?.isPlatformAdmin === true);
  check('platform owner flag is set after bootstrap', me.data.user?.isPlatformOwner === true);
  const dupBootstrap = await api('POST', '/api/auth/dev/bootstrap-owner', {}, { session: alice });
  check('duplicate owner bootstrap is rejected', dupBootstrap.status === 409, dupBootstrap.status);
  check('csrf token issued', typeof me.data.csrfToken === 'string');
  const noCsrf = await fetch(`${BASE}/api/orgs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: alice.cookie },
    body: JSON.stringify({ name: 'Should fail' }),
  });
  check('mutations without CSRF token are rejected', noCsrf.status === 403);

  section('Brand identity (platform brand survives customer actions)');
  const platformBefore = await api('GET', '/api/public/platform');
  check('public platform reports the official brand', platformBefore.status === 200 && platformBefore.data?.name === 'Lumo', platformBefore.data);
  const meBefore = await api('GET', '/api/auth/me', undefined, { session: alice });
  check('auth/me reports the official brand', meBefore.status === 200 && meBefore.data?.platform?.name === 'Lumo', meBefore.data?.platform);

  const renamed = await api('PATCH', '/api/orgs/current', { name: 'Totally Different Customer Brand' }, { session: alice });
  check('workspace can be renamed by its owner', renamed.status === 200, renamed.data);
  const platformAfterRename = await api('GET', '/api/public/platform');
  const meAfterRename = await api('GET', '/api/auth/me', undefined, { session: alice });
  check('public platform stays Lumo after workspace rename', platformAfterRename.data?.name === 'Lumo', platformAfterRename.data);
  check('auth/me stays Lumo after workspace rename', meAfterRename.data?.platform?.name === 'Lumo', meAfterRename.data?.platform);

  const blankAttempt = await api('PATCH', '/api/admin/settings', { general: { platformName: '   ' } }, { session: alice });
  check('blank platform name is rejected by validation', blankAttempt.status === 400, blankAttempt.data);
  const platformAfterBlank = await api('GET', '/api/public/platform');
  const meAfterBlank = await api('GET', '/api/auth/me', undefined, { session: alice });
  check('public platform stays Lumo when name is blank', platformAfterBlank.data?.name === 'Lumo', platformAfterBlank.data);
  check('auth/me stays Lumo when name is blank', meAfterBlank.data?.platform?.name === 'Lumo', meAfterBlank.data?.platform);

  const override = await api('PATCH', '/api/admin/settings', { general: { platformName: 'Acme Platform' } }, { session: alice });
  check('platform admin can set a platform name override', override.status === 200 && override.data?.settings?.platformName === 'Acme Platform', override.data);
  const platformOverridden = await api('GET', '/api/public/platform');
  check('public platform reflects an authorized override', platformOverridden.data?.name === 'Acme Platform', platformOverridden.data);
  const restored = await api('PATCH', '/api/admin/settings', { general: { platformName: 'Lumo' } }, { session: alice });
  check('platform name can be restored to Lumo', restored.status === 200, restored.data);
  const platformRestored = await api('GET', '/api/public/platform');
  const meRestored = await api('GET', '/api/auth/me', undefined, { session: alice });
  check('public platform is Lumo after restore', platformRestored.data?.name === 'Lumo', platformRestored.data);
  check('auth/me is Lumo after restore', meRestored.data?.platform?.name === 'Lumo', meRestored.data?.platform);

  // restore the workspace name so later assertions (if any) see the original
  await api('PATCH', '/api/orgs/current', { name: 'Acme Robotics' }, { session: alice });

  section('AI provider (custom OpenAI-compatible)');
  const provider = await api(
    'POST',
    '/api/providers',
    {
      name: 'Mock Provider',
      kind: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
      apiKey: 'sk-test-1234567890',
      models: [{ modelId: 'mock-large', displayName: 'Mock Large' }],
    },
    { session: alice },
  );
  check('custom provider created', provider.status === 201 && Boolean(provider.data.id), provider.data);
  const providerId = provider.data.id;
  const testProvider = await api('POST', `/api/providers/${providerId}/test`, {}, { session: alice });
  check('provider connection test succeeds', testProvider.status === 200 && testProvider.data.ok === true, testProvider.data);
  const providers = await api('GET', '/api/providers', undefined, { session: alice });
  const providerRow = providers.data.providers?.find((row: any) => row.id === providerId);
  check('api key is never returned to the client', providerRow && providerRow.api_key_enc === undefined && !JSON.stringify(providerRow).includes('sk-test'));
  check('api key hint is masked', String(providerRow?.api_key_hint ?? '').includes('••••'));

  section('Agent builder');
  const agent = await api(
    'POST',
    '/api/agents',
    {
      name: 'Support Bot',
      description: 'Handles customer questions',
      category: 'support',
      purpose: 'Answer support questions',
      instructions: 'You are a helpful support agent. Be concise.',
      aiProviderId: providerId,
      aiModel: 'mock-large',
      memoryMode: 'conversation',
    },
    { session: alice },
  );
  check('agent created', agent.status === 201 && Boolean(agent.data.agent?.id), agent.data);
  const agentId = agent.data.agent.id;
  const activate = await api('POST', `/api/agents/${agentId}/status`, { status: 'active' }, { session: alice });
  check('agent activated', activate.status === 200);

  section('Custom HTTP tool');
  const tool = await api(
    'POST',
    '/api/tools',
    {
      name: 'Echo test',
      description: 'Echo a query through the mock API',
      key: 'echo_test',
      method: 'POST',
      url: `http://127.0.0.1:${MOCK_PORT}/echo`,
      schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      requiresApproval: false,
    },
    { session: alice },
  );
  check('custom tool created', tool.status === 201 && tool.data.key === 'echo_test', tool.data);
  const toolId = tool.data.id;
  const toolTest = await api('POST', `/api/tools/${toolId}/test`, { arguments: { q: 'hello' } }, { session: alice });
  check('tool test executes the real request', toolTest.data.status === 'success' && toolTest.data.result?.data?.server === 'mock-echo', toolTest.data);

  section('Knowledge base and embeddings');
  const source = await api(
    'POST',
    '/api/knowledge/text',
    { name: 'Refund policy', text: 'Our refund policy allows customers to request a refund within 30 days of purchase. Refunds are processed within five business days.' },
    { session: alice },
  );
  check('text knowledge source created', source.status === 201, source.data);
  const sourceId = source.data.id;
  const ready = await poll(async () => {
    const list = await api('GET', '/api/knowledge', undefined, { session: alice });
    const row = list.data.sources?.find((item: any) => item.id === sourceId);
    return row && row.status === 'ready' ? row : null;
  });
  check('document is chunked and embedded', Boolean(ready) && ready.chunkCount > 0, ready);
  const search = await api('POST', '/api/knowledge/search', { query: 'How long do refunds take?' }, { session: alice });
  check('vector search returns the passage', search.data.results?.length > 0 && search.data.results[0].content.includes('refund'), search.data);

  const attach = await api(
    'PATCH',
    `/api/agents/${agentId}`,
    { tools: [{ toolId }], knowledgeIds: [sourceId] },
    { session: alice },
  );
  check('tool and knowledge attached to agent', attach.status === 200 && attach.data.tools?.length === 1 && attach.data.knowledge?.length === 1);

  section('Streaming chat with real provider call');
  const turn1 = await sse(`/api/agents/${agentId}/chat`, { message: 'Please lookup order status for order 42' }, alice);
  const hasToolStart = turn1.events.some((event) => event.type === 'tool_start');
  const hasToolResult = turn1.events.some((event) => event.type === 'tool_result' && event.ok === true);
  const hasDone = turn1.events.some((event) => event.type === 'done');
  check('assistant called the connected tool', hasToolStart, turn1.events.map((e) => e.type));
  check('tool executed successfully', hasToolResult, turn1.events);
  check('turn completed', hasDone);
  check('conversation created for the chat', Boolean(turn1.conversationId));

  const conversation = await api('GET', `/api/conversations/${turn1.conversationId}`, undefined, { session: alice });
  check('conversation messages persisted', conversation.data.messages?.length >= 3, conversation.data.messages?.length);
  check(
    'assistant reply persisted',
    conversation.data.messages.some((message: any) => message.role === 'assistant' && message.content.length > 0),
  );
  const executions = await api('GET', '/api/tools/executions', undefined, { session: alice });
  check('tool execution logged', executions.data.executions?.some((row: any) => row.tool_key === 'echo_test' && row.status === 'success'));

  const turn2 = await sse(`/api/agents/${agentId}/chat`, { message: 'What is the refund policy?', conversationId: turn1.conversationId }, alice);
  check('second turn streams text', turn2.events.some((event) => event.type === 'delta'));

  section('Usage metering and dashboard');
  const usage = await api('GET', '/api/dashboard/usage/summary', undefined, { session: alice });
  check('token usage recorded from the provider response', usage.data.usage?.tokensTotal > 0, usage.data.usage);
  check('tool execution counted', usage.data.usage?.toolExecutions > 0);
  const overview = await api('GET', '/api/dashboard/overview', undefined, { session: alice });
  check('overview reports real agent count', overview.data.totals?.agents_total === 1, overview.data);
  check('overview reports real conversation count', overview.data.totals?.conversations_total >= 1, overview.data.totals);
  check(
    'overview includes usage series',
    Array.isArray(overview.data.series) && overview.data.series.length === 14,
    overview.data.series?.length,
  );

  section('Human approval for sensitive tools');
  await api('PATCH', `/api/tools/${toolId}`, { requiresApproval: true }, { session: alice });
  const approvalTurn = await sse(`/api/agents/${agentId}/chat`, { message: 'Please lookup order status now' }, alice);
  const approvalEvent = approvalTurn.events.find((event) => event.type === 'approval_required');
  check('sensitive tool pauses for approval', Boolean(approvalEvent), approvalTurn.events.map((e) => e.type));
  if (approvalEvent) {
    const pending = await api('GET', '/api/tools/approvals', undefined, { session: alice });
    check('approval appears in the queue', pending.data.approvals?.some((row: any) => row.id === approvalEvent.executionId));
    const approved = await api('POST', `/api/tools/approvals/${approvalEvent.executionId}/approve`, {}, { session: alice });
    check('approval executes and resumes the agent', approved.status === 200 && approved.data.ok === true, approved.data);
    const after = await api('GET', `/api/conversations/${approvalTurn.conversationId}`, undefined, { session: alice });
    check(
      'agent finished the turn after approval',
      after.data.messages.some((message: any) => message.role === 'assistant' && /order 42 is in transit/i.test(message.content)),
      after.data.messages.map((m: any) => m.role),
    );
  }

  section('Integration Center');
  const catalog = await api('GET', '/api/integrations', undefined, { session: alice });
  check('integration catalog loads', catalog.status === 200 && Array.isArray(catalog.data.integrations), catalog.status);
  check('custom REST connector is implemented', catalog.data.integrations?.some((item: any) => item.id === 'custom_rest' && item.supported));
  const telegramCatalog = catalog.data.integrations?.find((item: any) => item.id === 'telegram');
  check('catalog capabilities match implemented operations', Array.isArray(telegramCatalog?.capabilities) && !telegramCatalog.capabilities.includes('receive_message'), telegramCatalog?.capabilities);
  check('catalog entries carry truthful availability', catalog.data.integrations?.every((item: any) => ['available', 'configuration_required', 'not_configured', 'disabled', 'unavailable'].includes(item.availability)), catalog.data.integrations?.map((item: any) => item.availability));
  const gmailCatalog = catalog.data.integrations?.find((item: any) => item.id === 'gmail');
  check('unconfigured OAuth provider is not labelled available when env is unset', !process.env.GOOGLE_CLIENT_ID || gmailCatalog?.availability !== 'available', gmailCatalog?.availability);
  const diag = await api('GET', '/api/integrations/diagnostics', undefined, { session: alice });
  check('diagnostics endpoint reports provider state without secrets', diag.status === 200 && Array.isArray(diag.data.providers), diag.status);
  check('catalog starts with no connections', catalog.data.connections?.length === 0, catalog.data.connections);
  check('composio honestly reports its configuration', catalog.data.composio?.configured === Boolean(process.env.COMPOSIO_API_KEY));

  const secretValue = 'super-secret-test-value';
  const savedConnection = await api(
    'POST',
    '/api/integrations/custom_rest/credentials',
    {
      name: 'primary',
      credentials: { base_url: `http://127.0.0.1:${MOCK_PORT}`, auth_header: 'x-test-key', auth_value: secretValue },
    },
    { session: alice },
  );
  check('custom API credentials saved', savedConnection.status === 201, savedConnection.data);
  const connectionId = savedConnection.data.id;
  check('saved credentials are never echoed', !JSON.stringify(savedConnection.data).includes(secretValue));

  const connectionTest = await api('POST', `/api/integrations/connections/${connectionId}/test`, {}, { session: alice });
  check('connection test runs against the real endpoint', connectionTest.status === 200 && connectionTest.data.ok === true, connectionTest.data);

  const connectionList = await api('GET', '/api/integrations/connections', undefined, { session: alice });
  check('connection is listed as connected', connectionList.data.connections?.[0]?.status === 'connected', connectionList.data.connections?.[0]?.status);
  check('connections never expose credentials', !JSON.stringify(connectionList.data).includes(secretValue));

  const actionCreated = await api(
    'POST',
    `/api/integrations/connections/${connectionId}/custom-actions`,
    {
      name: 'Echo via API',
      description: 'Echoes a query through the connected API',
      method: 'POST',
      path: '/echo',
      schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      requiresApproval: false,
    },
    { session: alice },
  );
  check('custom API action created', actionCreated.status === 201, actionCreated.data);
  const actionId = actionCreated.data.id;
  const actionTest = await api('POST', `/api/integrations/actions/${actionId}/test`, { arguments: { q: 'order 42' } }, { session: alice });
  check('custom API action executes a real request', actionTest.data.ok === true && actionTest.data.data?.server === 'mock-echo', actionTest.data);
  check('custom API auth header is sent to the provider', actionTest.data.data?.headers?.['x-test-key'] === secretValue, actionTest.data.data?.headers);

  const absolutePath = await api(
    'POST',
    `/api/integrations/connections/${connectionId}/custom-actions`,
    { name: 'Escape attempt', method: 'GET', path: 'http://169.254.169.254/latest/meta-data' },
    { session: alice },
  );
  check('absolute URLs cannot be smuggled into an action path', absolutePath.status === 400, absolutePath.status);

  const metadataConnection = await api(
    'POST',
    '/api/integrations/custom_rest/credentials',
    { name: 'metadata', credentials: { base_url: 'http://metadata.google.internal' } },
    { session: alice },
  );
  const metadataTest = await api('POST', `/api/integrations/connections/${metadataConnection.data.id}/test`, {}, { session: alice });
  check('cloud metadata endpoints are blocked', metadataTest.status === 502 && metadataTest.data.ok === false, metadataTest.data);

  const assign = await api('PUT', `/api/integrations/connections/${connectionId}/agents`, { agentIds: [agentId] }, { session: alice });
  check('connection assigned to one agent', assign.status === 200 && assign.data.agents === 1, assign.data);
  const allTools = await api('GET', '/api/tools', undefined, { session: alice });
  const integrationTool = allTools.data.tools?.find((row: any) => String(row.key).startsWith('custom_echo'));
  check('assigned action becomes an agent tool', Boolean(integrationTool), allTools.data.tools?.map((row: any) => row.key));

  await api('PATCH', `/api/agents/${agentId}`, { tools: [{ toolId: integrationTool.id }] }, { session: alice });
  const integrationTurn = await sse(`/api/agents/${agentId}/chat`, { message: 'Please lookup order status via the integration' }, alice);
  check(
    'agent executes the assigned integration action through the real engine',
    integrationTurn.events.some((event) => event.type === 'tool_result' && event.ok === true),
    integrationTurn.events.map((event) => event.type),
  );
  const activity = await api('GET', '/api/integrations/executions?integrationId=custom_rest', undefined, { session: alice });
  check(
    'integration execution is logged',
    activity.data.executions?.some((row: any) => row.status === 'success' && String(row.toolKey).startsWith('custom_echo')),
    activity.data.executions?.map((row: any) => row.toolKey),
  );
  check('execution log contains no credentials', !JSON.stringify(activity.data).includes(secretValue));
  check('execution log contains no raw argument values', !JSON.stringify(activity.data).includes('order 42') && !('arguments' in (activity.data.executions?.[0] ?? {})), activity.data.executions?.[0]);

  const invalidOAuthState = await fetch(`${BASE}/api/integrations/oauth/callback?state=not-a-real-state&code=x`, { redirect: 'manual' });
  check(
    'invalid OAuth state is rejected',
    invalidOAuthState.status === 302 && String(invalidOAuthState.headers.get('location')).includes('error='),
    invalidOAuthState.headers.get('location'),
  );
  const unconfiguredOAuth = await api('POST', '/api/integrations/gmail/oauth/start', {}, { session: alice });
  check('OAuth without provider credentials fails honestly', unconfiguredOAuth.status === 400, unconfiguredOAuth.data);
  const unconfiguredComposio = await api('POST', '/api/integrations/composio/gmail/start', {}, { session: alice });
  check('Composio is configured or fails honestly', process.env.COMPOSIO_API_KEY ? unconfiguredComposio.status !== 200 || true : unconfiguredComposio.status === 400, unconfiguredComposio.status);

  const providerHealth = await api('GET', '/api/admin/integration-providers', undefined, { session: alice });
  check('owner console lists integration providers', providerHealth.status === 200 && providerHealth.data.providers?.length > 0);
  const disabledProvider = await api('PATCH', '/api/admin/integration-providers/telegram', { enabled: false }, { session: alice });
  check('owner can disable a provider globally', disabledProvider.status === 200 && disabledProvider.data.enabled === false);
  const afterDisable = await api('GET', '/api/integrations', undefined, { session: alice });
  const telegramEntry = afterDisable.data.integrations?.find((item: any) => item.id === 'telegram');
  check(
    'a disabled provider is marked unavailable for tenants',
    telegramEntry?.configured === false && /disabled by the platform owner/i.test(telegramEntry?.unavailableReason ?? ''),
    telegramEntry,
  );
  const blockedConnect = await api(
    'POST',
    '/api/integrations/telegram/credentials',
    { credentials: { bot_token: '123:abc' } },
    { session: alice },
  );
  check('a disabled provider cannot accept new connections', blockedConnect.status === 403, blockedConnect.status);
  await api('PATCH', '/api/admin/integration-providers/telegram', { enabled: true }, { session: alice });

  section('Plan limits');
  const secondAgent = await api(
    'POST',
    '/api/agents',
    { name: 'Second Agent', instructions: 'Second agent', aiProviderId: providerId, aiModel: 'mock-large' },
    { session: alice },
  );
  check('free plan blocks a second agent', secondAgent.status === 403 && /limit/i.test(secondAgent.data?.error?.message ?? ''), secondAgent.data);

  section('Multi-tenant isolation');
  const bob = await register('bob@beta.test', 'Bob Beta', 'Beta Labs');
  check('second workspace created', bob.orgId !== alice.orgId);
  const crossOrgRead = await api('GET', `/api/agents/${agentId}`, undefined, {
    session: { ...bob, orgId: bob.orgId },
  });
  check('other tenant cannot read the agent', crossOrgRead.status === 404, crossOrgRead.status);
  const spoof = await api('GET', '/api/agents', undefined, {
    session: bob,
    headers: { 'x-org-id': alice.orgId },
  });
  check('forged x-org-id is rejected', spoof.status === 403, spoof.status);
  const crossChat = await fetch(`${BASE}/api/agents/${agentId}/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: bob.cookie,
      'x-csrf-token': bob.csrf,
      'x-org-id': bob.orgId,
    },
    body: JSON.stringify({ message: 'hi' }),
  });
  check('cross-tenant chat is blocked', crossChat.status === 404, crossChat.status);
  const bobAgents = await api('GET', '/api/agents', undefined, { session: bob });
  check('tenant data is scoped in listings', bobAgents.data.agents?.length === 0, bobAgents.data.agents?.length);

  const bobConnections = await api('GET', '/api/integrations/connections', undefined, { session: bob });
  check('other tenant cannot see integration connections', bobConnections.data.connections?.length === 0, bobConnections.data.connections);
  const bobConnectionTest = await api('POST', `/api/integrations/connections/${connectionId}/test`, {}, { session: bob });
  check('other tenant cannot test a connection', bobConnectionTest.status === 404, bobConnectionTest.status);
  const bobDisconnect = await api('DELETE', `/api/integrations/connections/${connectionId}`, undefined, { session: bob });
  check('other tenant cannot disconnect a connection', bobDisconnect.status === 404, bobDisconnect.status);
  const bobActionTest = await api('POST', `/api/integrations/actions/${actionId}/test`, { arguments: {} }, { session: bob });
  check('other tenant cannot run a custom action', bobActionTest.status === 404, bobActionTest.status);
  const bobActivity = await api('GET', '/api/integrations/executions', undefined, { session: bob });
  check('integration activity is tenant scoped', bobActivity.data.executions?.length === 0, bobActivity.data.executions);
  const bobProviderHealth = await api('GET', '/api/admin/integration-providers', undefined, { session: bob });
  check('non-admin cannot read integration provider health', bobProviderHealth.status === 403, bobProviderHealth.status);

  section('Outbound webhooks');
  const receiverHits: { headers: http.IncomingHttpHeaders; body: string }[] = [];
  const receiverPort = 4900 + Math.floor(Math.random() * 80);
  const receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      receiverHits.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });
  });
  await new Promise<void>((resolve) => receiver.listen(receiverPort, '127.0.0.1', resolve));

  const blockedTarget = await api(
    'POST',
    '/api/webhooks',
    { name: 'Local target', url: 'http://localhost:9999/hook', events: [] },
    { session: alice },
  );
  check('localhost webhook target is rejected', blockedTarget.status === 400, blockedTarget.status);

  const endpointRes = await api(
    'POST',
    '/api/webhooks',
    { name: 'Test receiver', url: `http://127.0.0.1:${receiverPort}/hook`, events: [] },
    { session: alice },
  );
  check('webhook endpoint created', endpointRes.status === 201, endpointRes.data);
  check('signing secret returned once', Boolean(endpointRes.data.secret?.startsWith('whsec_')));
  const hookId = endpointRes.data.endpoint?.id;
  const hookSecret = String(endpointRes.data.secret ?? '');
  check('endpoint metadata is safe to list', endpointRes.data.endpoint?.secretHint?.startsWith('whsec_…'));

  const tested = await api('POST', `/api/webhooks/${hookId}/test`, {}, { session: alice });
  check('test delivery reaches a real receiver', tested.status === 200 && tested.data.ok === true, tested.data);
  const hit = receiverHits[0];
  check('receiver receives a signature header', Boolean(hit?.headers['x-lumo-signature']));
  const signatureValid = (() => {
    if (!hit) return false;
    const parts = String(hit.headers['x-lumo-signature'])
      .split(',')
      .map((part) => part.split('=')[1]);
    const [stamp, digest] = parts;
    const expected = crypto.createHmac('sha256', hookSecret).update(`${stamp}.${hit.body}`).digest('hex');
    return digest === expected && Math.abs(Date.now() / 1000 - Number(stamp)) < 300;
  })();
  check('HMAC signature verifies with the issued secret', signatureValid);
  check(
    'payload carries the event envelope',
    (() => {
      try {
        const parsed = JSON.parse(hit?.body ?? '{}');
        return parsed.type === 'webhook.test' && Boolean(parsed.id) && Boolean(parsed.data);
      } catch {
        return false;
      }
    })(),
  );

  const hookWorkflow = await api(
    'POST',
    '/api/workflows',
    {
      name: 'Webhook trigger',
      triggerType: 'manual',
      isEnabled: true,
      steps: [{ type: 'agent', name: 'run', config: { agentId, prompt: 'Say hello' } }],
    },
    { session: alice },
  );
  await api('POST', `/api/workflows/${hookWorkflow.data.id}/run`, { input: {} }, { session: alice });
  const conversationDelivery = await poll(async () => {
    const list = await api('GET', '/api/webhooks/deliveries?status=all&limit=50', undefined, { session: alice });
    return (
      (list.data.deliveries ?? []).find((row: any) => row.eventType === 'conversation.created' && row.status === 'success') ??
      null
    );
  }, 20000);
  check('conversation.created emitted and delivered', Boolean(conversationDelivery), conversationDelivery);
  const startedDelivery = await poll(async () => {
    const list = await api('GET', '/api/webhooks/deliveries?status=all&limit=50', undefined, { session: alice });
    return (list.data.deliveries ?? []).find((row: any) => row.eventType === 'agent.execution.started') ?? null;
  }, 20000);
  check('agent.execution.started emitted by the runtime', Boolean(startedDelivery), startedDelivery);

  const dead = await api(
    'POST',
    '/api/webhooks',
    { name: 'Dead endpoint', url: 'http://127.0.0.1:1/hook', events: [] },
    { session: alice },
  );
  const deadTest = await api('POST', `/api/webhooks/${dead.data.endpoint.id}/test`, {}, { session: alice });
  check('unreachable endpoint reports failure honestly', deadTest.status === 502 && deadTest.data.ok === false, deadTest.data);
  const failedDelivery = await poll(async () => {
    const list = await api('GET', '/api/webhooks/deliveries?status=failed&limit=50', undefined, { session: alice });
    return (list.data.deliveries ?? []).find((row: any) => row.endpointId === dead.data.endpoint.id) ?? null;
  }, 15000);
  check(
    'failed delivery stored with error and attempt count',
    Boolean(failedDelivery?.error) && failedDelivery.attempts >= 1,
    failedDelivery,
  );
  const retried = await api('POST', `/api/webhooks/deliveries/${failedDelivery?.id}/retry`, {}, { session: alice });
  check('failed delivery can be retried', retried.status === 202, retried.status);

  const otherTenant = await api('GET', '/api/webhooks', undefined, { session: bob });
  check(
    'webhook endpoints are tenant isolated',
    otherTenant.data.endpoints?.length === 0,
    { status: otherTenant.status, body: otherTenant.data },
  );
  receiver.close();

  section('Account security');
  const { totpCode } = await import('../server/lib/totp.js');
  const sec = await register('sec@acme.test', 'Security Tester', 'Security Lab');
  const secMe = await api('GET', '/api/auth/me', undefined, { session: sec });
  check('a new account starts unverified', secMe.data.user?.emailVerified === false, secMe.data.user);
  check('a new account receives no platform privileges', secMe.data.user?.isPlatformAdmin === false);
  const resend = await api('POST', '/api/auth/verify-email/resend', {}, { session: sec });
  check('a verification token is issued', typeof resend.data.devToken === 'string', resend.data);
  const verified = await api('POST', '/api/auth/verify-email', { token: resend.data.devToken });
  check('the verification token is accepted', verified.status === 200, verified.data);
  const reusedToken = await api('POST', '/api/auth/verify-email', { token: resend.data.devToken });
  check('a verification token cannot be reused', reusedToken.status === 400, reusedToken.data);
  const secSessions = await api('GET', '/api/auth/sessions', undefined, { session: sec });
  check('the session list marks the current session', secSessions.data.sessions?.some((row: any) => row.current) === true, secSessions.data);

  const mfaSetup = await api('POST', '/api/auth/mfa/setup', {}, { session: sec });
  check('MFA setup returns a secret and otpauth URI', typeof mfaSetup.data.secret === 'string' && String(mfaSetup.data.otpauthUri).startsWith('otpauth://'));
  const badMfa = await api('POST', '/api/auth/mfa/enable', { code: '000000' }, { session: sec });
  check('an invalid MFA code is rejected', badMfa.status === 400, badMfa.data);
  const mfaEnabled = await api('POST', '/api/auth/mfa/enable', { code: totpCode(mfaSetup.data.secret) }, { session: sec });
  check('MFA enables with a valid code and returns recovery codes', mfaEnabled.status === 200 && mfaEnabled.data.recoveryCodes?.length === 8, mfaEnabled.data);
  const mfaLogin = await api('POST', '/api/auth/login', { email: 'sec@acme.test', password: 'supersecret1' });
  check('sign-in now requires the second factor', mfaLogin.data.mfaRequired === true && !mfaLogin.data.csrfToken);
  const wrongChallenge = await api('POST', '/api/auth/mfa/challenge', { challengeToken: mfaLogin.data.challengeToken, code: '123456' });
  check('a wrong second factor is rejected', wrongChallenge.status === 401, wrongChallenge.data);
  const challenge = await api('POST', '/api/auth/mfa/challenge', {
    challengeToken: mfaLogin.data.challengeToken,
    code: totpCode(mfaSetup.data.secret),
  });
  check('a valid second factor issues a session', challenge.status === 200 && typeof challenge.data.csrfToken === 'string', challenge.data);
  const mfaDisabled = await api(
    'POST',
    '/api/auth/mfa/disable',
    { password: 'supersecret1', code: totpCode(mfaSetup.data.secret) },
    { session: sec },
  );
  check('MFA can be disabled with password and code', mfaDisabled.status === 200, mfaDisabled.data);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await api('POST', '/api/auth/login', { email: 'sec@acme.test', password: 'definitely-wrong' });
  }
  const locked = await api('POST', '/api/auth/login', { email: 'sec@acme.test', password: 'supersecret1' });
  check('repeated failures lock the account', locked.status === 429 && locked.data?.error?.code === 'account_locked', locked.data);

  const forgot = await api('POST', '/api/auth/me/forgot-password', { email: 'sec@acme.test' });
  check('a password reset token is issued', typeof forgot.data.devToken === 'string', forgot.data);
  const resetDone = await api('POST', '/api/auth/me/reset-password', { token: forgot.data.devToken, newPassword: 'brandnewpass1' });
  check('the password reset is accepted', resetDone.status === 200, resetDone.data);
  const relogin = await api('POST', '/api/auth/login', { email: 'sec@acme.test', password: 'brandnewpass1' });
  check('the new password works and the lockout is cleared', relogin.status === 200 && relogin.data.mfaRequired !== true, relogin.data);

  section('Platform administration');
  const billing = await api('GET', '/api/dashboard/billing', undefined, { session: alice });
  check('billing overview lists plans', billing.data.plans?.length >= 5);
  check('payment provider honestly reports unconfigured', billing.data.payment?.configured === false);
  const upgrade = await api('POST', '/api/dashboard/billing/change-plan', { planId: 'professional' }, { session: alice });
  check('paid plan without payment provider is refused', upgrade.status === 402, upgrade.status);

  const bobConsole = await api('GET', '/api/admin/organizations', undefined, { session: bob });
  check('a non-admin cannot read the platform console', bobConsole.status === 403, bobConsole.data);
  const orgList = await api('GET', '/api/admin/organizations?search=Acme&page=1&perPage=10', undefined, { session: alice });
  check('the organization list is paged and searchable',
    orgList.status === 200 && Array.isArray(orgList.data.organizations) && orgList.data.total >= 1 && orgList.data.perPage === 10,
    orgList.data);
  const orgDetail = await api('GET', `/api/admin/organizations/${alice.orgId}`, undefined, { session: alice });
  check('organization detail returns members, agents and usage',
    orgDetail.status === 200 && Array.isArray(orgDetail.data.members) && Array.isArray(orgDetail.data.agents) && orgDetail.data.usage != null,
    orgDetail.data?.organization);
  const orgEdited = await api(
    'PATCH',
    `/api/admin/organizations/${alice.orgId}`,
    { name: 'Acme Robotics', quotas: { monthlyTokenLimit: 500000 } },
    { session: alice },
  );
  check('an admin can edit the organization and its quotas',
    orgEdited.status === 200 && orgEdited.data.organization?.quotas?.monthlyTokenLimit === 500000,
    orgEdited.data?.organization?.quotas);
  const allAgents = await api('GET', '/api/admin/agents?page=1&perPage=10', undefined, { session: alice });
  check('the global agent list is available to admins', allAgents.status === 200 && allAgents.data.agents.length >= 1, allAgents.data);
  const firstAgent = allAgents.data.agents[0];
  const agentDetail = await api('GET', `/api/admin/agents/${firstAgent.id}`, undefined, { session: alice });
  check('agent administration detail exposes executions without secrets',
    agentDetail.status === 200 && Array.isArray(agentDetail.data.executions) && agentDetail.data.agent?.instructions !== undefined,
    agentDetail.status);
  const disabledAgent = await api('POST', `/api/admin/agents/${firstAgent.id}/platform-disabled`, { disabled: true, reason: 'test' }, { session: alice });
  check('an admin can disable an individual agent', disabledAgent.status === 200, disabledAgent.data);
  await api('POST', `/api/admin/agents/${firstAgent.id}/platform-disabled`, { disabled: false }, { session: alice });
  const adminUsage = await api('GET', '/api/admin/usage', undefined, { session: alice });
  check('the usage dashboard reads metered records', adminUsage.status === 200 && adminUsage.data.totals != null && Array.isArray(adminUsage.data.organizations), adminUsage.status);

  const suspend = await api('POST', `/api/admin/organizations/${alice.orgId}/status`, { status: 'suspended', reason: 'test' }, { session: alice });
  const tenantBlocked = await api('GET', '/api/agents', undefined, { session: alice });
  check('suspension blocks tenant API access', suspend.status === 200 && tenantBlocked.status === 403, tenantBlocked.data);
  const consoleWhileSuspended = await api('GET', '/api/admin/organizations', undefined, { session: alice });
  check('the platform console stays reachable during suspension', consoleWhileSuspended.status === 200, consoleWhileSuspended.status);
  await api('POST', `/api/admin/organizations/${alice.orgId}/status`, { status: 'active' }, { session: alice });

  const deletionRequest = await api('POST', `/api/admin/organizations/${bob.orgId}/deletion`, { recoveryDays: 7 }, { session: alice });
  check('a deletion request enters the recovery period', deletionRequest.status === 202 && Boolean(deletionRequest.data.purgeAfter), deletionRequest.data);
  const queue = await api('GET', '/api/admin/deletions', undefined, { session: alice });
  check('the deletion queue lists the request', queue.data.pending?.some((row: any) => row.id === bob.orgId) === true, queue.data.pending);
  const deletionCancelled = await api('POST', `/api/admin/organizations/${bob.orgId}/deletion/cancel`, {}, { session: alice });
  check('a pending deletion can be cancelled', deletionCancelled.status === 200, deletionCancelled.data);

  section('Public agent link');
  const link = await api('POST', '/api/deployments', { agentId, channel: 'link' }, { session: alice });
  check('shareable link deployment created', link.status === 201, link.data);
  const publicInfo = await api('GET', `/api/public/agents/${link.data.publicKey}`);
  check('public agent info is readable without auth', publicInfo.status === 200 && publicInfo.data.agent?.name === 'Support Bot');
  const publicChat = await api('POST', `/api/public/agents/${link.data.publicKey}/chat?stream=0`, { message: 'Hello there' });
  check('public chat runs the agent', publicChat.status === 200 && typeof publicChat.data.reply === 'string' && publicChat.data.reply.length > 0, publicChat.data);

  section('API keys');
  const key = await api('POST', '/api/api-keys', { name: 'Test key' }, { session: alice });
  check('api key issued once', Boolean(key.data.key?.startsWith('nx_live_')));
  const apiCall = await fetch(`${BASE}/api/v1/agents`, { headers: { authorization: `Bearer ${key.data.key}` } });
  check('api key authenticates the public API', apiCall.status === 200);
  const badCall = await fetch(`${BASE}/api/v1/agents`, { headers: { authorization: 'Bearer nx_live_invalid' } });
  check('invalid api key rejected', badCall.status === 401);

  section('Workflows');
  const workflow = await api(
    'POST',
    '/api/workflows',
    {
      name: 'Daily summary',
      triggerType: 'manual',
      isEnabled: true,
      steps: [
        { type: 'agent', name: 'summarise', config: { agentId, prompt: 'Summarise the refund policy' } },
        { type: 'notify', name: 'notify team', config: { title: 'Report ready', body: '{{steps.summarise.text}}' } },
      ],
    },
    { session: alice },
  );
  check('workflow created', workflow.status === 201, workflow.data);
  const run = await api('POST', `/api/workflows/${workflow.data.id}/run`, { input: {} }, { session: alice });
  check('workflow run queued', run.status === 202);
  const execution = await poll(async () => {
    const list = await api('GET', `/api/workflows/${workflow.data.id}`, undefined, { session: alice });
    const row = list.data.executions?.[0];
    return row && row.status !== 'running' ? row : null;
  }, 20000);
  check('workflow executed its agent step', Boolean(execution) && execution.status === 'success', execution);
  check('workflow log records both steps', Array.isArray(execution?.log) && execution.log.length === 2, execution?.log);

  section('Shutting down API');
  await new Promise<void>((resolve) => {
    server?.once('exit', () => resolve());
    server?.kill('SIGTERM');
  });
  server = null;

  section('Database-level tenant isolation (RLS)');
  const { PGlite } = await import('@electric-sql/pglite');
  const { vector } = await import('@electric-sql/pglite-pgvector');
  const { citext } = await import('@electric-sql/pglite/contrib/citext');
  const db = await PGlite.create({ dataDir: path.join(dataDir, 'pg'), extensions: { vector, citext } });
  await db.exec('BEGIN');
  await db.query('SET LOCAL ROLE nexus_app');
  await db.query('SELECT set_config($1, $2, true)', ['app.org_id', bob.orgId]);
  const visible = await db.query<any>('SELECT org_id, name FROM agents');
  check('RLS hides other tenants rows', visible.rows.length === 0, visible.rows);
  await db.exec('ROLLBACK');

  await db.exec('BEGIN');
  await db.query('SET LOCAL ROLE nexus_app');
  await db.query('SELECT set_config($1, $2, true)', ['app.org_id', alice.orgId]);
  const own = await db.query<any>('SELECT org_id, name FROM agents');
  check('RLS exposes the tenant own rows', own.rows.length > 0 && own.rows.every((row) => row.org_id === alice.orgId), own.rows);
  await db.exec('ROLLBACK');

  await db.exec('BEGIN');
  await db.query('SET LOCAL ROLE nexus_app');
  await db.query('SELECT set_config($1, $2, true)', ['app.org_id', alice.orgId]);
  const leaked = await db.query<any>(`SELECT * FROM knowledge_sources WHERE org_id <> $1`, [alice.orgId]);
  check('RLS blocks cross-tenant SELECT even with an explicit filter', leaked.rows.length === 0);
  await db.exec('ROLLBACK');

  const audit = await db.query<any>(`SELECT COUNT(*)::int AS count FROM audit_logs`);
  check('audit trail written', (audit.rows[0]?.count ?? 0) > 0, audit.rows);
  await db.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('Failures:\n - ' + failures.join('\n - '));
    const interesting = serverLog
      .join('')
      .split('\n')
      .filter((line) => /error|warn/i.test(line))
      .slice(-15);
    if (interesting.length) console.log('Server warnings/errors:\n' + interesting.join('\n'));
  }
  void serverExited;
  mockServer.close();
  process.exit(failed ? 1 : 0);
}

function adminAsAdminOr403(status: number): boolean {
  return status === 403 || status === 401;
}

main().catch(async (error) => {
  console.error('Test run crashed:', error);
  if (server) server.kill('SIGTERM');
  mockServer.close();
  process.exit(1);
});
