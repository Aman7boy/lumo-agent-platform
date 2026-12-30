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
let lastLinkCallbackUrl: string | undefined;
let mockHideFromUserList = false;
let mockGmailLinkCount = 0;
const mockAccountSettings = new Map<
  string,
  { userId: string; authConfigId: string; toolkit: string; status?: string; statusReason?: string | null }
>();
const mockLog: { method: string; path: string; key?: string }[] = [];
const mockAuthConfigs: any[] = [
  { id: 'ac_mock_gmail', auth_scheme: 'OAUTH2', is_composio_managed: true, status: 'ENABLED', toolkit: { slug: 'gmail' } },
];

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
          {
            slug: 'airtable',
            name: 'Airtable',
            auth_schemes: [{ scheme: 'OAUTH2' }],
            meta: { name: 'Airtable', description: 'Database service', logo: 'https://example.test/airtable.png', categories: [{ name: 'Productivity' }], tools_count: 2 },
          },
          {
            slug: 'amelia',
            auth_schemes: [{ scheme: 'S2S_OAUTH2' }],
            meta: { name: 'Amelia', description: 'Booking service', logo: 'https://example.test/amelia.png', categories: [{ name: 'Business' }], tools_count: 2 },
          },
          {
            slug: 'mcpx',
            auth_schemes: [{ scheme: 'DCR_OAUTH' }],
            meta: { name: 'MCP X', description: 'MCP app', logo: 'https://example.test/mcp.png', categories: [{ name: 'Automation' }], tools_count: 2 },
          },
          {
            slug: 'cimdapp',
            auth_schemes: [{ scheme: 'CIMD_OAUTH' }],
            meta: { name: 'CIMD App', description: 'MCP app with managed login', logo: 'https://example.test/cimd.png', categories: [{ name: 'Automation' }], tools_count: 2 },
          },
          {
            slug: 'keyapp',
            auth_schemes: [{ scheme: 'API_KEY' }],
            meta: { name: 'Key App', description: 'API key app', logo: 'https://example.test/key.png', categories: [{ name: 'Automation' }], tools_count: 2 },
          },
        ],
        next_cursor: null,
      });
      return;
    }
    if (url.pathname.includes('/toolkits/') && req.method === 'GET') {
      const slug = url.pathname.split('/toolkits/')[1] ?? '';
      const details: Record<string, any> = {
        gmail: {
          slug: 'gmail',
          meta: { name: 'Gmail' },
          composio_managed_auth_schemes: ['OAUTH2'],
          auth_config_details: [{ mode: 'OAUTH2', fields: { auth_config_creation: { required: [{ name: 'client_id' }, { name: 'client_secret' }] }, connected_account_initiation: { required: [] } } }],
        },
        airtable: {
          slug: 'airtable',
          meta: { name: 'Airtable' },
          composio_managed_auth_schemes: ['OAUTH2'],
          auth_config_details: [{ mode: 'OAUTH2', fields: { auth_config_creation: { required: [{ name: 'client_id' }, { name: 'client_secret' }] }, connected_account_initiation: { required: [] } } }],
        },
        amelia: {
          slug: 'amelia',
          meta: { name: 'Amelia' },
          composio_managed_auth_schemes: [],
          auth_config_details: [{ mode: 'S2S_OAUTH2', fields: { auth_config_creation: { required: [] }, connected_account_initiation: { required: [{ name: 'full' }, { name: 'client_id' }, { name: 'client_secret' }] } } }],
        },
        mcpx: {
          slug: 'mcpx',
          meta: { name: 'MCP X' },
          composio_managed_auth_schemes: [],
          auth_config_details: [{ mode: 'DCR_OAUTH', fields: { auth_config_creation: { required: [] }, connected_account_initiation: { required: [] } } }],
        },
        cimdapp: {
          slug: 'cimdapp',
          meta: { name: 'CIMD App' },
          composio_managed_auth_schemes: ['CIMD_OAUTH'],
          auth_config_details: [{ mode: 'CIMD_OAUTH', fields: { auth_config_creation: { required: [] }, connected_account_initiation: { required: [] } } }],
        },
        keyapp: {
          slug: 'keyapp',
          meta: { name: 'Key App' },
          composio_managed_auth_schemes: [],
          auth_config_details: [{ mode: 'API_KEY', fields: { auth_config_creation: { required: [] }, connected_account_initiation: { required: [{ name: 'generic_api_key' }] } } }],
        },
      };
      if (!details[slug]) {
        json(404, { error: { message: 'Toolkit not found' } });
        return;
      }
      json(200, details[slug]);
      return;
    }
    if (url.pathname.endsWith('/tools')) {
      json(200, { items: [MOCK_TOOL, MOCK_WRITE_TOOL], next_cursor: null });
      return;
    }
    if (url.pathname.endsWith('/auth_configs') && req.method === 'GET') {
      const slug = url.searchParams.get('toolkit_slug');
      const items = slug ? mockAuthConfigs.filter((item) => item.toolkit?.slug === slug) : mockAuthConfigs;
      json(200, { items, next_cursor: null });
      return;
    }
    if (url.pathname.endsWith('/auth_configs') && req.method === 'POST') {
      const slug = String(body?.toolkit?.slug ?? '');
      const created = {
        id: `ac_mock_${slug}_${body?.auth_config?.authScheme ?? 'managed'}`,
        auth_scheme: body?.auth_config?.authScheme ?? 'OAUTH2',
        is_composio_managed: body?.auth_config?.type === 'use_composio_managed_auth',
        status: 'ENABLED',
        toolkit: { slug },
      };
      mockAuthConfigs.push(created);
      json(201, { auth_config: created });
      return;
    }
    if (url.pathname.endsWith('/connected_accounts/link')) {
      lastLinkUserId = body?.user_id ?? undefined;
      lastLinkCallbackUrl = body?.callback_url ?? undefined;
      const authCfg = mockAuthConfigs.find((item) => item.id === body?.auth_config_id);
      const toolkitSlug = String(authCfg?.toolkit?.slug ?? 'gmail');
      let connectedAccountId = `ca_mock_${toolkitSlug}_1`;
      if (toolkitSlug === 'gmail') {
        mockGmailLinkCount += 1;
        connectedAccountId = mockGmailLinkCount === 1 ? LINKED_ACCOUNT_ID : `ca_mock_gmail_${mockGmailLinkCount}`;
      }
      mockAccountSettings.set(connectedAccountId, {
        userId: String(body?.user_id ?? ''),
        authConfigId: String(body?.auth_config_id ?? ''),
        toolkit: toolkitSlug,
      });
      json(200, {
        redirect_url: 'https://connect.composio.test/mock',
        connected_account_id: connectedAccountId,
        expires_at: null,
      });
      return;
    }
    if (url.pathname.endsWith('/connected_accounts') && req.method === 'GET') {
      const userFilter = url.searchParams.get('user_ids');
      const items = [...mockAccountSettings.entries()]
        .filter(([, setting]) => !mockHideFromUserList && (!userFilter || setting.userId === userFilter))
        .map(([id, setting]) => ({
          id,
          status: setting.status ?? 'ACTIVE',
          status_reason: setting.statusReason ?? null,
          toolkit: { slug: setting.toolkit },
          auth_config_id: setting.authConfigId || undefined,
          // Deprecated field; the wrong value proves ownership does not rely on it.
          user_id: 'legacy-deprecated-id',
          alias: 'Primary Gmail',
          account_identity: { email: 'customer@example.com' },
        }));
      json(200, { items, next_cursor: null });
      return;
    }
    if (url.pathname.includes('/connected_accounts/') && req.method === 'GET') {
      const requestedId = decodeURIComponent(url.pathname.split('/connected_accounts/')[1] ?? LINKED_ACCOUNT_ID);
      const setting = mockAccountSettings.get(requestedId) ?? { userId: lastLinkUserId ?? '', authConfigId: '', toolkit: 'gmail' };
      json(200, {
        id: requestedId,
        status: setting.status ?? 'ACTIVE',
        status_reason: setting.statusReason ?? null,
        toolkit: { slug: setting.toolkit || 'gmail' },
        auth_config_id: setting.authConfigId || undefined,
        user_id: 'legacy-deprecated-id',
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

    const manualSecret = await api(
      'PATCH',
      '/api/admin/composio-settings',
      { webhookSecret: 'manual-webhook-signing-secret-123' },
      { session: owner },
    );
    check('webhook signing secret can be saved without the API key', manualSecret.status === 200 && manualSecret.data.webhook.secretConfigured === true, manualSecret.data);
    check('response never echoes the raw webhook secret', manualSecret.status === 200 && !manualSecret.text.includes('manual-webhook-signing-secret-123'), manualSecret.text.slice(0, 200));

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

    const clearedSecret = await api('PATCH', '/api/admin/composio-settings', { clearWebhookSecret: true }, { session: owner });
    check('webhook signing secret can be cleared', clearedSecret.status === 200 && clearedSecret.data.webhook.secretConfigured === false, clearedSecret.data);
  }

  section('Toolkit discovery');
  let gmailCredentialId: string | null = null;
  {
    const catalog = await api('GET', '/api/integrations', undefined, { session: alice });
    const gmail = (catalog.data?.integrations ?? []).find((row: any) => row.toolkitSlug === 'gmail');
    check('real Gmail toolkit appears from the catalog', Boolean(gmail), catalog.data?.integrations?.slice(0, 3));

    const airtable = (catalog.data?.integrations ?? []).find((row: any) => row.id === 'composio_airtable');
    check('OAuth2 app without an auth config is still shown in the catalog', Boolean(airtable) && airtable.availability === 'available' && airtable.configured === true, airtable);
    const amelia = (catalog.data?.integrations ?? []).find((row: any) => row.id === 'composio_amelia' || row.toolkitSlug === 'amelia');
    check('server-to-server OAuth app stays in the catalog', Boolean(amelia), amelia);

    const airtableStart = await api('POST', '/api/integrations/composio/airtable/start', { connectionScope: 'org_workspace' }, { session: alice });
    check('missing OAuth2 login is created automatically on connect', airtableStart.status === 200 && Boolean(airtableStart.data.redirectUrl), airtableStart.data);
    check('managed auth config was posted to Composio', mockLog.some((entry) => entry.method === 'POST' && entry.path.endsWith('/auth_configs')) && mockAuthConfigs.some((item) => item.toolkit?.slug === 'airtable' && item.is_composio_managed === true));

    const ameliaStart = await api('POST', '/api/integrations/composio/amelia/start', { connectionScope: 'org_workspace' }, { session: alice });
    const ameliaMessage = String(ameliaStart.data?.error?.message ?? ameliaStart.data?.message ?? '');
    check('server-to-server OAuth app opens the hosted sign-in form instead of failing', ameliaStart.status === 200 && Boolean(ameliaStart.data.redirectUrl), ameliaStart.data ?? ameliaMessage);
    check('custom S2S_OAUTH2 auth config was created for the app', mockAuthConfigs.some((item) => item.toolkit?.slug === 'amelia' && item.auth_scheme === 'S2S_OAUTH2' && item.is_composio_managed === false));

    const mcpStart = await api('POST', '/api/integrations/composio/mcpx/start', { connectionScope: 'org_workspace' }, { session: alice });
    check('MCP app with DCR_OAUTH opens the hosted login', mcpStart.status === 200 && Boolean(mcpStart.data.redirectUrl), mcpStart.data);
    check('custom DCR_OAUTH auth config was created for the MCP app', mockAuthConfigs.some((item) => item.toolkit?.slug === 'mcpx' && item.auth_scheme === 'DCR_OAUTH' && item.is_composio_managed === false));

    const cimdStart = await api('POST', '/api/integrations/composio/cimdapp/start', { connectionScope: 'org_workspace' }, { session: alice });
    check('MCP app with managed CIMD_OAUTH opens the hosted login', cimdStart.status === 200 && Boolean(cimdStart.data.redirectUrl), cimdStart.data);
    check('managed auth config was created for the CIMD_OAUTH app', mockAuthConfigs.some((item) => item.toolkit?.slug === 'cimdapp' && item.is_composio_managed === true));

    const keyStart = await api('POST', '/api/integrations/composio/keyapp/start', { connectionScope: 'org_workspace' }, { session: alice });
    check('API key app opens the hosted login without prior dashboard setup', keyStart.status === 200 && Boolean(keyStart.data.redirectUrl), keyStart.data);
    check('custom API_KEY auth config was created', mockAuthConfigs.some((item) => item.toolkit?.slug === 'keyapp' && item.auth_scheme === 'API_KEY' && item.is_composio_managed === false));

    const catalogAfterSetup = await api('GET', '/api/integrations', undefined, { session: alice });
    const airtableAfter = (catalogAfterSetup.data?.integrations ?? []).find((row: any) => row.id === 'composio_airtable');
    const ameliaAfter = (catalogAfterSetup.data?.integrations ?? []).find((row: any) => row.id === 'composio_amelia');
    check('saved Composio rows do not shadow live toolkits as unavailable', Boolean(airtableAfter) && airtableAfter.availability === 'available' && airtableAfter.supported === true && Boolean(ameliaAfter) && ameliaAfter.availability === 'available' && ameliaAfter.supported === true, { airtableAfter, ameliaAfter });

    const startedLink = await api('POST', '/api/integrations/composio/gmail/start', { connectionScope: 'org_workspace' }, { session: alice });
    check('connect link returns a Composio redirect URL', startedLink.status === 200 && Boolean(startedLink.data.redirectUrl), startedLink.data);
    check('link was created with the platform key server-side', mockLog.some((entry) => entry.path.endsWith('/connected_accounts/link') && entry.key === MOCK_API_KEY));
    const callbackState = lastLinkCallbackUrl ? new URL(lastLinkCallbackUrl).searchParams.get('state') ?? '' : '';
    check('connect callback URL carries a one-time state', Boolean(callbackState) && Boolean(lastLinkCallbackUrl?.includes('/api/integrations/composio/callback?state=')), lastLinkCallbackUrl);
    check('connect response does not expose the callback state', !JSON.stringify(startedLink.data).includes(callbackState || 'never-present'), startedLink.data);

    const noState = await fetch(`${BASE}/api/integrations/composio/callback?connected_account_id=${LINKED_ACCOUNT_ID}&status=success`, { redirect: 'manual' });
    const noStateUrl = noState.headers.get('location') ?? '';
    check('callback without state is rejected', noStateUrl.includes('error=') && !noStateUrl.includes('connected=composio'), noStateUrl);

    const callback = await fetch(`${BASE}/api/integrations/composio/callback?connected_account_id=${LINKED_ACCOUNT_ID}&status=success&state=${encodeURIComponent(callbackState)}`, { redirect: 'manual' });
    check('callback verifies the connection', callback.status >= 300 && callback.status < 400, callback.status);
    const callbackUrl = callback.headers.get('location') ?? '';
    check('callback redirect reports a connected, not pending, result', callbackUrl.includes('connected=composio'), callbackUrl);
    if (!callbackUrl.includes('connected=composio')) {
      console.log(`  … callback landed on: ${callbackUrl}`);
      console.log(`  … mock last link user id: ${lastLinkUserId ?? '(none)'}`);
    }

    const replay = await fetch(`${BASE}/api/integrations/composio/callback?connected_account_id=${LINKED_ACCOUNT_ID}&status=success&state=${encodeURIComponent(callbackState)}`, { redirect: 'manual' });
    const replayUrl = replay.headers.get('location') ?? '';
    check('one-time state cannot be replayed', replayUrl.includes('error=') && !replayUrl.includes('connected=composio'), replayUrl);

    const connections = await api('GET', '/api/integrations/connections', undefined, { session: alice });
    const row = (connections.data?.connections ?? []).find((c: any) => c.externalAccountId === LINKED_ACCOUNT_ID);
    gmailCredentialId = row?.id ?? null;
    check('connection is stored for the right tenant only', Boolean(row) && row.status === 'connected', connections.data);

    const bobConnections = await api('GET', '/api/integrations/connections', undefined, { session: bob });
    check('second tenant cannot see the first tenant connection', !(bobConnections.data?.connections ?? []).some((c: any) => c.externalAccountId === LINKED_ACCOUNT_ID));

    const bobActions = await api('GET', `/api/integrations/connections/${gmailCredentialId}/actions`, undefined, { session: bob });
    check('second tenant cannot read actions of another tenant connection', bobActions.status === 404 || bobActions.status === 403, bobActions.status);
  }

  section('Composio callback states and ownership');
  {
    const startAirtable = async () => {
      const started = await api('POST', '/api/integrations/composio/airtable/start', { connectionScope: 'org_workspace' }, { session: alice });
      const state = lastLinkCallbackUrl ? new URL(lastLinkCallbackUrl).searchParams.get('state') ?? '' : '';
      return { started, state };
    };
    const airtableConnection = async () => {
      const list = await api('GET', '/api/integrations/connections', undefined, { session: alice });
      return (list.data?.connections ?? []).find((c: any) => c.integrationId === 'composio_airtable');
    };
    const callCallback = (params: Record<string, string>) =>
      fetch(`${BASE}/api/integrations/composio/callback?${new URLSearchParams(params).toString()}`, { redirect: 'manual' });

    let air = await startAirtable();
    const failedCallback = await callCallback({ connected_account_id: 'ca_mock_airtable_1', status: 'failed', state: air.state });
    const failedUrl = failedCallback.headers.get('location') ?? '';
    check('failed callback redirects with an error, not connected', failedUrl.includes('error=') && !failedUrl.includes('connected=composio'), failedUrl);
    const failedRow = await airtableConnection();
    check('failed callback stores the failed connection state', failedRow?.status === 'failed' && Boolean(failedRow?.statusReason), failedRow);

    air = await startAirtable();
    mockAccountSettings.set('ca_mock_airtable_1', {
      ...(mockAccountSettings.get('ca_mock_airtable_1')!),
      status: 'EXPIRED',
      statusReason: 'The access token expired',
    });
    const expiredCallback = await callCallback({ connected_account_id: 'ca_mock_airtable_1', status: 'success', state: air.state });
    const expiredUrl = expiredCallback.headers.get('location') ?? '';
    const expiredRow = await airtableConnection();
    check('expired Composio account maps to the expired state', expiredRow?.status === 'expired' && expiredRow?.statusReason === 'The access token expired', expiredRow);
    check('expired callback is not reported as connected', expiredUrl.includes('failed=composio') && !expiredUrl.includes('connected=composio'), expiredUrl);

    air = await startAirtable();
    mockAccountSettings.set('ca_mock_airtable_1', {
      ...(mockAccountSettings.get('ca_mock_airtable_1')!),
      status: 'REVOKED',
      statusReason: 'Revoked by the provider',
    });
    await callCallback({ connected_account_id: 'ca_mock_airtable_1', status: 'success', state: air.state });
    const revokedRow = await airtableConnection();
    check('revoked Composio account maps to the revoked state', revokedRow?.status === 'revoked' && revokedRow?.statusReason === 'Revoked by the provider', revokedRow);

    air = await startAirtable();
    mockHideFromUserList = true;
    const foreignCallback = await callCallback({ connected_account_id: 'ca_mock_airtable_1', status: 'success', state: air.state });
    mockHideFromUserList = false;
    const foreignUrl = foreignCallback.headers.get('location') ?? '';
    check('callback rejects an account not owned by this workspace user', foreignUrl.includes('error=') && !foreignUrl.includes('connected=composio'), foreignUrl);
    const pendingRow = await airtableConnection();
    check('rejected ownership keeps the connection pending', pendingRow?.status === 'pending', pendingRow);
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
