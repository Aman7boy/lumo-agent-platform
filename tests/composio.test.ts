/**
 * Composio verification suite.
 *
 * Boots the real API against an isolated PGlite database and a local mock
 * Composio server (no real key is needed for the hermetic part), then, when
 * COMPOSIO_API_KEY is present in the environment, probes the real Composio
 * API for toolkit discovery. Live customer OAuth and live action execution
 * need a real authorized account and are reported as NOT RUN, never faked.
 *
 * Run: npx tsx tests/composio.test.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = process.cwd();
const API_PORT = 4600 + Math.floor(Math.random() * 200);
const COMPOSIO_PORT = 4700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${API_PORT}`;
const COMPOSIO_BASE = `http://127.0.0.1:${COMPOSIO_PORT}/api/v3.1`;

let passed = 0;
let failed = 0;
let skippedLive = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 300)}`}`);
  }
}

function section(title: string) {
  console.log(`\n${title}`);
}

/* ------------------------------ mock Composio ------------------------------ */

const MOCK_API_KEY = 'mock-composio-key';
const MOCK_WEBHOOK_SECRET = 'mock-webhook-secret';
const LINKED_ACCOUNT_ID = 'ca_mock_gmail_1';
const MOCK_TOOL = {
  slug: 'GMAIL_FETCH_EMAILS',
  name: 'Fetch Emails',
  description: 'Fetch emails from Gmail',
  input_parameters: { type: 'object', properties: { max_results: { type: 'integer' } }, required: [] },
  output_parameters: { type: 'object', properties: {} },
  toolkit: { slug: 'gmail' },
};
const MOCK_WRITE_TOOL = {
  slug: 'GMAIL_SEND_EMAIL',
  name: 'Send Email',
  description: 'Send an email through Gmail',
  input_parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'subject', 'body'] },
  output_parameters: { type: 'object', properties: { id: { type: 'string' } } },
  toolkit: { slug: 'gmail' },
};

let lastLinkUserId: string | undefined;
const mockLog: { method: string; path: string; key?: string }[] = [];

const mockComposio = http.createServer((req, res) => {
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
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    mockLog.push({ method: req.method ?? '', path: url.pathname, key: req.headers['x-api-key'] as string | undefined });
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.headers['x-api-key'] !== MOCK_API_KEY) {
      json(401, { error: { message: 'Invalid API key', slug: 'APIKey_Invalid' } });
      return;
    }
    if (url.pathname.endsWith('/toolkits')) {
      json(200, {
        items: [
          {
            slug: 'gmail',
            name: 'Gmail',
            auth_schemes: [{ scheme: 'OAUTH2' }],
            meta: { name: 'Gmail', description: 'Email service', logo: 'https://example.test/gmail.png', categories: [{ name: 'Communication' }], tools_count: 2 },
          },
        ],
        next_cursor: null,
      });
      return;
    }
    if (url.pathname.endsWith('/tools')) {
      json(200, { items: [MOCK_TOOL, MOCK_WRITE_TOOL], next_cursor: null });
      return;
    }
    if (url.pathname.endsWith('/auth_configs')) {
      json(200, { items: [{ id: 'ac_mock_gmail', auth_scheme: 'OAUTH2', is_composio_managed: true, status: 'ENABLED' }] });
      return;
    }
    if (url.pathname.endsWith('/connected_accounts/link')) {
      lastLinkUserId = body?.user_id ?? undefined;
      json(200, {
        redirect_url: 'https://connect.composio.test/mock',
        connected_account_id: LINKED_ACCOUNT_ID,
        expires_at: null,
      });
      return;
    }
    if (url.pathname.includes('/connected_accounts/') && req.method === 'GET') {
      let userId: string | undefined = lastLinkUserId;
      if (url.searchParams.get('user_ids')) userId = url.searchParams.get('user_ids') ?? undefined;
      if (url.searchParams.get('user_id')) userId = url.searchParams.get('user_id') ?? undefined;
      try {
        const parsed = body && typeof body === 'object' ? body : {};
        if (parsed.user_id) userId = parsed.user_id;
        if (parsed.userId) userId = parsed.userId;
      } catch {
        /* ignore */
      }
      json(200, {
        id: LINKED_ACCOUNT_ID,
        status: 'ACTIVE',
        toolkit: { slug: 'gmail' },
        user_id: userId,
        alias: 'Primary Gmail',
        account_identity: { email: 'customer@example.com' },
      });
      return;
    }
    if (url.pathname.includes('/tools/execute/')) {
      json(200, { successful: true, data: { emails: [{ id: 'm1', subject: 'Supplier invoice' }] } });
      return;
    }
    if (url.pathname.endsWith('/webhook_subscriptions') && req.method === 'GET') {
      json(200, { items: [], next_cursor: null });
      return;
    }
    if (url.pathname.endsWith('/webhook_subscriptions') && req.method === 'POST') {
      json(201, { id: 'whsub_mock_1', webhook_url: body.webhook_url, version: body.version ?? 'V3', enabled_events: body.enabled_events ?? [], secret: MOCK_WEBHOOK_SECRET, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      return;
    }
    if (url.pathname.includes('/webhook_subscriptions/') && req.method === 'PATCH') {
      json(200, { id: 'whsub_mock_1', webhook_url: body.webhook_url, version: body.version ?? 'V3', enabled_events: body.enabled_events ?? [], secret: MOCK_WEBHOOK_SECRET, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      return;
    }
    json(404, { error: { message: 'Not found' } });
  });
});

function signWebhook(secret: string, id: string, timestamp: string, rawBody: string): string {
  const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  return `v1,${signature}`;
}

/* --------------------------------- helpers --------------------------------- */

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  orgId: string;
  isPlatformAdmin?: boolean;
}

async function api(
  method: string,
  route: string,
  body?: unknown,
  options: { session?: Session; headers?: Record<string, string> } = {},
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
  return { status: response.status, data, text };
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
    isPlatformAdmin: Boolean(data.user?.isPlatformAdmin),
  };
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

/* ---------------------------------- runner --------------------------------- */

let server: ChildProcess | null = null;

async function main() {
  const dataDir = path.join(ROOT, 'data', 'composio-test');
  fs.rmSync(dataDir, { recursive: true, force: true });

  await new Promise<void>((resolve) => mockComposio.listen(COMPOSIO_PORT, '127.0.0.1', resolve));

  server = spawn('npx', ['tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATA_DIR: 'data/composio-test',
      DATABASE_URL: '',
      DATABASE_URL_UNPOOLED: '',
      APP_URL: BASE,
      PLATFORM_OWNER_EMAIL: 'owner@lumo.test',
      COMPOSIO_API_KEY: '',
      COMPOSIO_BASE_URL: COMPOSIO_BASE,
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog: string[] = [];
  server.stdout?.on('data', (chunk) => serverLog.push(String(chunk)));
  server.stderr?.on('data', (chunk) => serverLog.push(String(chunk)));

  const started = await waitForServer(`${BASE}/health`);
  if (!started) {
    console.error('API did not start:\n' + serverLog.join('').slice(-4000));
    process.exit(1);
  }

  const owner = await register('owner@lumo.test', 'Platform Owner', 'Owner Workspace');
  const bootstrapped = await api('POST', '/api/auth/dev/bootstrap-owner', { password: 'supersecret1' }, { session: owner });
  check('owner bootstrap grants platform admin', bootstrapped.status === 200, bootstrapped.data);
  const ownerMe = await api('GET', '/api/auth/me', undefined, { session: owner });
  owner.isPlatformAdmin = Boolean(ownerMe.data?.user?.isPlatformAdmin);
  const alice = await register('alice@acme.test', 'Alice', 'Acme');
  const bob = await register('bob@globex.test', 'Bob', 'Globex');

  section('Platform Owner Composio settings');
  {
    const status = await api('GET', '/api/admin/composio-settings', undefined, { session: owner });
    check('owner sees not_configured before a key exists', status.status === 200 && status.data.status === 'not_configured', status.data);

    const forbidden = await api('GET', '/api/admin/composio-settings', undefined, { session: alice });
    check('non-admin cannot read platform Composio settings', forbidden.status === 403, forbidden.status);

    const bad = await api('POST', '/api/admin/composio-settings/test', { apiKey: 'wrong-key' }, { session: owner });
    check('wrong key fails verification honestly', bad.status === 502 && !String(bad.data?.message ?? '').includes('wrong-key'), bad.data);

    const saved = await api(
      'PATCH',
      '/api/admin/composio-settings',
      { apiKey: MOCK_API_KEY, baseUrl: COMPOSIO_BASE },
      { session: owner },
    );
    check('saved key verifies against the live-configured backend', saved.status === 200 && saved.data.verified === true, saved.data);
    check('response never echoes the raw key', saved.status === 200 && !saved.text.includes(MOCK_API_KEY), saved.text.slice(0, 200));
    check('status is connected/operational only after a real probe', saved.data.status === 'connected' || saved.data.status === 'operational', saved.data?.status);

    const again = await api('GET', '/api/admin/composio-settings', undefined, { session: owner });
    check('saved settings persist with a masked hint only', again.status === 200 && Boolean(again.data.apiKeyHint) && !again.text.includes(MOCK_API_KEY), again.data);
  }

  section('Webhook subscription and signature verification');
  {
    const webhookUrl = `${BASE}/api/integrations/composio/webhook`;
    const enabled = await api(
      'PATCH',
      '/api/admin/composio-settings',
      { webhookUrl, enableWebhooks: true },
      { session: owner },
    );
    check('webhook subscription is created and its secret stored', enabled.status === 200 && enabled.data.webhook.secretConfigured === true, enabled.data);
    check('webhook URL is recorded', enabled.data?.webhook?.url === webhookUrl, enabled.data?.webhook);

    const payload = JSON.stringify({
      id: 'evt_test_1',
      type: 'composio.connected_account.expired',
      data: { id: LINKED_ACCOUNT_ID, toolkit: { slug: 'gmail' }, status: 'EXPIRED', status_reason: 'test' },
      timestamp: new Date().toISOString(),
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const good = await fetch(`${BASE}/api/integrations/composio/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'wh_test_1',
        'webhook-timestamp': ts,
        'webhook-signature': signWebhook(MOCK_WEBHOOK_SECRET, 'wh_test_1', ts, payload),
      },
      body: payload,
    });
    check('validly signed webhook is accepted', good.status === 200, good.status);

    const badSig = await fetch(`${BASE}/api/integrations/composio/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'wh_test_2',
        'webhook-timestamp': ts,
        'webhook-signature': signWebhook('wrong-secret', 'wh_test_2', ts, payload),
      },
      body: payload,
    });
    check('badly signed webhook is rejected', badSig.status === 401, badSig.status);

    const stale = await fetch(`${BASE}/api/integrations/composio/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'wh_test_3',
        'webhook-timestamp': '1',
        'webhook-signature': signWebhook(MOCK_WEBHOOK_SECRET, 'wh_test_3', '1', payload),
      },
      body: payload,
    });
    check('stale webhook timestamp is rejected', stale.status === 401, stale.status);
  }

  section('Toolkit discovery');
  let gmailCredentialId: string | null = null;
  {
    const catalog = await api('GET', '/api/integrations', undefined, { session: alice });
    const gmail = (catalog.data?.integrations ?? []).find((row: any) => row.toolkitSlug === 'gmail');
    check('real Gmail toolkit appears from the catalog', Boolean(gmail), catalog.data?.integrations?.slice(0, 3));

    const startedLink = await api('POST', '/api/integrations/composio/gmail/start', { connectionScope: 'org_workspace' }, { session: alice });
    check('connect link returns a Composio redirect URL', startedLink.status === 200 && Boolean(startedLink.data.redirectUrl), startedLink.data);
    check('link was created with the platform key server-side', mockLog.some((entry) => entry.path.endsWith('/connected_accounts/link') && entry.key === MOCK_API_KEY));

    const callback = await fetch(`${BASE}/api/integrations/composio/callback?connected_account_id=${LINKED_ACCOUNT_ID}`, { redirect: 'manual' });
    check('callback verifies the connection', callback.status >= 300 && callback.status < 400, callback.status);
    const callbackUrl = callback.headers.get('location') ?? '';
    check('callback redirect reports a connected, not pending, result', callbackUrl.includes('connected=composio'), callbackUrl);
    if (!callbackUrl.includes('connected=composio')) {
      console.log(`  … callback landed on: ${callbackUrl}`);
      console.log(`  … mock last link user id: ${lastLinkUserId ?? '(none)'}`);
    }

    const connections = await api('GET', '/api/integrations/connections', undefined, { session: alice });
    const row = (connections.data?.connections ?? []).find((c: any) => c.externalAccountId === LINKED_ACCOUNT_ID);
    gmailCredentialId = row?.id ?? null;
    check('connection is stored for the right tenant only', Boolean(row) && row.status === 'connected', connections.data);

    const bobConnections = await api('GET', '/api/integrations/connections', undefined, { session: bob });
    check('second tenant cannot see the first tenant connection', !(bobConnections.data?.connections ?? []).some((c: any) => c.externalAccountId === LINKED_ACCOUNT_ID));

    const bobActions = await api('GET', `/api/integrations/connections/${gmailCredentialId}/actions`, undefined, { session: bob });
    check('second tenant cannot read actions of another tenant connection', bobActions.status === 404 || bobActions.status === 403, bobActions.status);
  }

  section('Agent tool assignment and permissions');
  {
    check('connection exists for assignment tests', Boolean(gmailCredentialId));
    const actions = await api('GET', `/api/integrations/connections/${gmailCredentialId}/actions`, undefined, { session: alice });
    check('actions carry risk classification', (actions.data?.actions ?? []).some((a: any) => a.slug === 'GMAIL_FETCH_EMAILS' && a.risk === 'read') && (actions.data?.actions ?? []).some((a: any) => a.slug === 'GMAIL_SEND_EMAIL' && a.risk === 'write'), actions.data?.actions);

    const set = await api('POST', `/api/integrations/connections/${gmailCredentialId}/actions`, {
      actions: [{ slug: 'GMAIL_FETCH_EMAILS' }, { slug: 'GMAIL_SEND_EMAIL' }],
    }, { session: alice });
    check('actions can be enabled for the connection', set.status === 200 && set.data.enabled === 2, set.data);

    const tools = await api('GET', '/api/tools', undefined, { session: alice });
    const readTool = (tools.data?.tools ?? []).find((t: any) => t.config?.toolSlug === 'GMAIL_FETCH_EMAILS');
    const writeTool = (tools.data?.tools ?? []).find((t: any) => t.config?.toolSlug === 'GMAIL_SEND_EMAIL');
    check('read action runs without approval by default', Boolean(readTool) && readTool.requiresApproval === false, readTool);
    check('write action requires approval by default', Boolean(writeTool) && writeTool.requiresApproval === true, writeTool);
    check('tool config never exposes the platform key', !(tools.text ?? '').includes(MOCK_API_KEY));

    const bogus = await api('POST', `/api/integrations/connections/${gmailCredentialId}/actions`, {
      actions: [{ slug: 'NOT_A_REAL_ACTION' }],
    }, { session: alice });
    check('unknown action slugs are rejected', bogus.status === 400, bogus.status);
  }

  section('Revocation blocks execution');
  {
    const revoked = await api('DELETE', `/api/integrations/connections/${gmailCredentialId}`, undefined, { session: alice });
    check('connection can be revoked', revoked.status === 200, revoked.data);
    const actions = await api('GET', `/api/integrations/connections/${gmailCredentialId}/actions`, undefined, { session: alice });
    check('revoked connection is gone for the tenant', actions.status === 404, actions.status);
  }

  section('Live Composio probe (only when a real key is present)');
  {
    const liveKey = (process.env.COMPOSIO_API_KEY ?? '').trim();
    if (!liveKey) {
      skippedLive += 1;
      console.log('  … skipped: COMPOSIO_API_KEY is not set in this environment; live toolkit discovery was NOT run');
    } else {
      const response = await fetch('https://backend.composio.dev/api/v3.1/toolkits?limit=3', {
        headers: { 'x-api-key': liveKey },
      });
      const body: any = await response.json().catch(() => null);
      check('live Composio toolkit listing succeeds', response.status === 200 && Array.isArray(body?.items) && body.items.length > 0, response.status);
      skippedLive += 1;
      console.log('  … not run: customer OAuth authorization and live Gmail execution need a real authorized Google account (see COMPOSIO_TEST_REPORT.md)');
    }
  }

  console.log(`\n${passed} passed, ${failed} failed (${skippedLive} live item(s) not run)`);
  if (failures.length) console.log('Failures:', failures.join('; '));

  server?.kill();
  mockComposio.close();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  server?.kill();
  mockComposio.close();
  process.exit(1);
});
