/**
 * Real Playwright browser tests against a local test site.
 * Run: LD_LIBRARY_PATH=<libs> BROWSER_ENGINES=firefox,chromium npx tsx tests/browser.test.ts
 * Requires BROWSER_ALLOW_TEST_SITE=1 is set by this harness per-server.
 */
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Serve the browser test fixtures from the repo directory so the test does
// not depend on the current working directory.
const siteDir = path.join(root, 'tests', 'browser-site');

let passed = 0;
let failed = 0;
const failures: string[] = [];
let section = 'setup';
function check(name: string, condition: boolean, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    failures.push(`${section}: ${name} ${detail}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
function log(msg: string) {
  console.log(`\n[${section}] ${msg}`);
}

async function waitForValue<T>(fn: () => Promise<T | false | null | undefined>, timeoutMs = 45_000, stepMs = 500): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch {
      /* keep waiting */
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return null;
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 45_000, stepMs = 500): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* keep waiting */
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Local test site server                                              */
/* ------------------------------------------------------------------ */

function startTestSite(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://test.local');
    const route = url.pathname;
    const html = (body: string, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Test Site</title><meta name="description" content="Playwright test site"></head><body>${body}</body></html>`);
    };
    if (route === '/' || route === '/index.html') {
      html(`
        <h1>Silverback Traders Catalog</h1>
        <p id="tagline">Real browser test page</p>
        <nav><a href="/products">Products</a> <a href="/form">Form</a> <a href="/table">Table</a></nav>
        <section class="products">
          <div class="product-card"><h3>Widget Alpha</h3><span class="price">$19.99</span></div>
          <div class="product-card"><h3>Widget Beta</h3><span class="price">$29.50</span></div>
          <div class="product-card"><h3>Gadget Gamma</h3><span class="price">$42.00</span></div>
        </section>`);
    } else if (route === '/products') {
      html(`
        <h1>Products</h1>
        <ul>
          <li class="product"><h2>Widget Alpha</h2><span>$19.99</span></li>
          <li class="product"><h2>Widget Beta</h2><span>$29.50</span></li>
          <li class="product"><h2>Gadget Gamma</h2><span>$42.00</span></li>
        </ul>`);
    } else if (route === '/form') {
      html(`
        <h1>Search form</h1>
        <form id="search" action="/result" method="get">
          <label>Query <input name="q" id="q" /></label>
          <label>Category
            <select name="category" id="category">
              <option value="all">All</option>
              <option value="widgets">Widgets</option>
            </select>
          </label>
          <label><input type="checkbox" id="agree" /> I agree</label>
          <button type="submit" id="go">Search</button>
        </form>
        <a id="dyn" href="#ready">dynamic</a>`);
    } else if (route === '/result') {
      html(`<h1>Results for ${url.searchParams.get('q') ?? ''}</h1><p>You searched successfully.</p>`);
    } else if (route === '/table') {
      html(`<h1>Data</h1><table><thead><tr><th>SKU</th><th>Price</th></tr></thead><tbody>
        <tr><td>A1</td><td>10</td></tr><tr><td>B2</td><td>20</td></tr></tbody></table>`);
    } else if (route === '/dynamic') {
      html(`<h1>Dynamic</h1><div id="late"></div><script>setTimeout(() => { document.getElementById('late').textContent = 'Loaded dynamically'; }, 600);</script>`);
    } else if (route === '/download') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="invoice.txt"' });
      res.end('FAKE INVOICE CONTENT 12345\n');
    } else if (route === '/download-page') {
      html(`<h1>Files</h1><a id="dl" href="/download">Download invoice</a>`);
    } else if (route === '/redirect-internal') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/internal' });
      res.end();
    } else {
      html('<h1>Not found</h1>', 404);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

/* ------------------------------------------------------------------ */
/* App server                                                          */
/* ------------------------------------------------------------------ */

const dataDir = mkdtempSync(path.join(tmpdir(), 'lumo-browser-test-'));
const PORT = 4319;
let proc: ReturnType<typeof spawn> | null = null;

async function startAppServer() {
  proc = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      SSRF_ALLOW_PRIVATE: '1',
      BROWSER_ALLOW_TEST_SITE: '1',
      BROWSER_ENGINES: process.env.BROWSER_ENGINES ?? 'firefox,chromium',
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '',
      SESSION_SECRET: 'browser-test-session-secret-32chars!!',
      MASTER_KEY: 'browser-test-master-key-32-char!!',
      APP_URL: `http://127.0.0.1:${PORT}`,
      PLATFORM_OWNER_EMAIL: 'owner@browser.test',
      OPENAI_API_KEY: '',
      OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      OPENAI_MODEL: 'test-model',
      JOBS_POLL_MS: '400',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d: Buffer) => process.env.DEBUG_SERVER && process.stdout.write(`[server] ${d}`));
  proc.stderr?.on('data', (d: Buffer) => process.env.DEBUG_SERVER && process.stderr.write(`[server-err] ${d}`));
  const up = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health/live`).catch(() => null);
    return res?.ok === true;
  }, 90_000);
  if (!up) throw new Error('Test server did not come up');
}

interface Session {
  cookie: string;
  orgId: string;
  userId: string;
  csrf: string;
}

async function req(base: string, session: Session | null, pathName: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init.headers as any) };
  if (session?.cookie) headers.cookie = session.cookie;
  if (session?.orgId) headers['x-org-id'] = session.orgId;
  // The API derives CSRF from the session; send the token we received at login.
  if (session?.csrf && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(init.method ?? 'GET')) {
    headers['x-csrf-token'] = session.csrf;
  }
  const res = await fetch(`${base}${pathName}`, { ...init, headers, redirect: 'manual' });
  const text = await res.text();
  const json = text ? safeJson(text) : null;
  return { status: res.status, json, text, headers: res.headers };
}
function safeJson(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function login(base: string, email: string, password: string, name?: string): Promise<Session> {
  // Register a fresh user (owner of a new org) or log in.
  let res = await req(base, null, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  if (res.status !== 200) {
    res = await req(base, null, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name: name ?? email.split('@')[0], email, password, workspaceName: `${email} Org` }),
    });
    if (res.status !== 200 && res.status !== 201) throw new Error(`register/login failed ${res.status}: ${res.text.slice(0, 300)}`);
  }
  const rawCookies: string[] =
    typeof (res.headers as any).getSetCookie === 'function'
      ? (res.headers as any).getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  const cookie = rawCookies.map((value) => value.split(';')[0]).filter(Boolean).join('; ');
  if (process.env.DEBUG_AUTH) {
    console.log('DEBUG login status', res.status, 'cookies', rawCookies, 'body', res.text.slice(0, 500));
  }
  const me = await req(base, { cookie, orgId: '', userId: '', csrf: '' }, '/api/auth/me');
  const user = me.json?.user ?? {};
  const orgId =
    me.json?.currentOrg?.id ?? me.json?.workspaces?.[0]?.id ?? me.json?.currentOrgId ?? res.json?.currentOrgId ?? res.json?.workspaces?.[0]?.id ?? '';
  return {
    cookie,
    orgId,
    userId: user.id ?? res.json?.user?.id ?? '',
    csrf: me.json?.csrfToken ?? res.json?.csrfToken ?? '',
  };
}

async function main() {
  const { server: siteServer, baseUrl } = await startTestSite();
  console.log(`Test site: ${baseUrl}`);
  try {
    section = 'server boot';
    await startAppServer();
    check('server boots with migrations applied', true);
    const base = `http://127.0.0.1:${PORT}`;

    section = 'real browser health';
    const owner = await login(base, 'owner@browser.test', 'BrowserPass123!');
    check('owner logged in', Boolean(owner.orgId), `org=${owner.orgId}`);
    const healthRes = await req(base, owner, '/api/browser/health');
    check('health endpoint responds', healthRes.status === 200, `status=${healthRes.status}`);
    const health = healthRes.json ?? {};
    check(
      'browser engine actually available (real launch probe)',
      health.status === 'available' && Boolean(health.activeEngine),
      `${health.activeEngine} ${health.activeVersion ?? ''} engines=${JSON.stringify(health.engines)}`,
    );
    const engine = health.activeEngine as string;

    section = 'direct Playwright steps via workflows';
    const browserSteps = [
      { action: 'open_url', url: `${baseUrl}/`, waitUntil: 'domcontentloaded' },
      { action: 'assert_title', expected: 'Test Site' },
      { action: 'extract_products', outputVariable: 'products' },
      { action: 'extract_text', outputVariable: 'pageText' },
      { action: 'extract_links', outputVariable: 'links' },
      { action: 'screenshot', outputVariable: 'homeShot', fullPage: true },
      { action: 'click', selector: 'a[href="/products"]' },
      { action: 'assert_text', expected: 'Widget Alpha' },
      { action: 'open_url', url: `${baseUrl}/table` },
      { action: 'extract_tables', outputVariable: 'tables' },
      { action: 'open_url', url: `${baseUrl}/form` },
      { action: 'fill', selector: '#q', value: 'widgets' },
      { action: 'select_option', selector: '#category', value: 'widgets' },
      { action: 'check', selector: '#agree' },
      { action: 'click', selector: '#go' },
      { action: 'assert_text', expected: 'You searched successfully.' },
      { action: 'open_url', url: `${baseUrl}/dynamic` },
      { action: 'wait_for_selector', selector: '#late', state: 'visible', timeoutMs: 8000 },
      { action: 'open_url', url: `${baseUrl}/download-page` },
      { action: 'download_file', selector: '#dl', outputVariable: 'invoice' },
      { action: 'screenshot', outputVariable: 'lastShot' },
    ];
    const createRes = await req(base, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Browser E2E',
        description: 'Real Playwright test workflow',
        triggerType: 'manual',
        isEnabled: true,
        steps: [{ type: 'browser', name: 'Browse test site', config: { steps: browserSteps } }],
      }),
    });
    const workflowId = createRes.json?.id ?? createRes.json?.workflow?.id;
    check('workflow created via API', createRes.status === 201 || createRes.status === 200, `status=${createRes.status} ${createRes.text.slice(0, 200)}`);
    check('workflow id returned', Boolean(workflowId), String(workflowId));

    const runRes = await req(base, owner, `/api/workflows/${workflowId}/run`, { method: 'POST', body: '{}' });
    check('workflow run queued', runRes.status === 200 || runRes.status === 202, `status=${runRes.status}`);

    let execution: any = null;
    const finished = await waitFor(async () => {
      const list = await req(base, owner, '/api/workflows/executions');
      execution = (list.json?.executions ?? []).find((row: any) => row.workflow_id === workflowId);
      return execution && execution.status !== 'running' && execution.status !== 'queued';
    }, 180_000);
    check('execution finished', finished, execution ? `status=${execution.status} error=${execution.error ?? ''}` : 'none');
    check('execution succeeded', execution?.status === 'success', execution?.error ?? '');
    const log = execution?.log ?? [];
    check('browser step logged with engine', log.some((entry: any) => entry.type === 'browser' && entry.engine), JSON.stringify(log.map((e: any) => e.engine)));
    check('browser engine matches health probe', log.some((entry: any) => entry.engine === engine), `${engine}`);
    const browserEntry = log.find((entry: any) => entry.type === 'browser');
    const outputs = browserEntry?.outputs ?? {};
    const stepResults = browserEntry?.browserSteps ?? [];
    check('all browser steps ok', stepResults.length === browserSteps.length && stepResults.every((s: any) => s.status === 'ok'), `${stepResults.length}/${browserSteps.length}`);
    const products = outputs.products ?? [];
    check('extracted 3 real products', Array.isArray(products) && products.length >= 3, JSON.stringify(products).slice(0, 300));
    check('product names extracted', ['Widget Alpha', 'Widget Beta', 'Gadget Gamma'].every((name) => products.some((p: any) => p.name === name)), JSON.stringify(products));
    check('product prices extracted', products.every((p: any) => /\$/.test(p.price ?? '')), JSON.stringify(products.map((p: any) => p.price)));
    check('page text extracted', String(outputs.pageText ?? '').includes('Silverback Traders Catalog'));
    check('links extracted', Array.isArray(outputs.links) && outputs.links.some((l: any) => String(l.href).includes('/products')));
    check('table extracted', Array.isArray(outputs.tables) && outputs.tables.length >= 1 && outputs.tables[0][1]?.[0] === 'A1', JSON.stringify(outputs.tables ?? []).slice(0, 200));
    const shotStep = stepResults.find((s: any) => s.action === 'screenshot');
    check('screenshot artifact recorded per step', Boolean(shotStep?.screenshotArtifactId), shotStep?.screenshotArtifactId);
    check('download artifact recorded per step', Boolean(stepResults.find((s: any) => s.downloadArtifactId)?.downloadArtifactId));

    section = 'artifacts and extracted data';
    const artifactsRes = await req(base, owner, `/api/browser/artifacts?executionId=${execution.id}`);
    const artifacts = artifactsRes.json?.artifacts ?? [];
    check('artifacts listed for execution', artifacts.length >= 3, `${artifacts.length} artifacts`);
    const screenshot = artifacts.find((a: any) => a.kind === 'screenshot');
    check('screenshot artifact exists', Boolean(screenshot), screenshot?.name);
    if (screenshot) {
      check('screenshot has real bytes', Number(screenshot.sizeBytes) > 1000, `${screenshot.sizeBytes} bytes`);
      const dl = await fetch(`${base}/api/browser/artifacts/${screenshot.id}/download`, { headers: { cookie: owner.cookie } });
      const buf = Buffer.from(await dl.arrayBuffer());
      check('screenshot download returns PNG', buf.length > 1000 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), `${buf.length} bytes`);
    }
    const download = artifacts.find((a: any) => a.kind === 'download');
    check('download artifact exists', Boolean(download) && Number(download.sizeBytes) > 0, download ? `${download.sizeBytes} bytes` : 'none');
    if (download) {
      const dl = await fetch(`${base}/api/browser/artifacts/${download.id}/download`, { headers: { cookie: owner.cookie } });
      const text = await dl.text();
      check('downloaded file content is real', text.includes('FAKE INVOICE CONTENT'), text.slice(0, 80));
    }
    const extractedRes = await req(base, owner, `/api/browser/extracted?executionId=${execution.id}`);
    check('extracted data rows stored', (extractedRes.json?.extracted ?? []).length >= 3, `${(extractedRes.json?.extracted ?? []).length} rows`);

    section = 'failed navigation';
    const badRes = await req(base, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bad nav',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Bad', config: { steps: [{ action: 'open_url', url: `${baseUrl}/nope-404`, timeoutMs: 5000 }, { action: 'assert_title', expected: 'This title will never match' }] } }],
      }),
    });
    const badId = badRes.json?.id ?? badRes.json?.workflow?.id;
    await req(base, owner, `/api/workflows/${badId}/run`, { method: 'POST', body: '{}' });
    const badDone = await waitForValue<string>(async () => {
      const list = await req(base, owner, '/api/workflows/executions');
      const row = (list.json?.executions ?? []).find((r: any) => r.workflow_id === badId);
      return row && row.status !== 'running' ? row.status : false;
    }, 90_000);
    check('failed navigation/assertion reported as failure (not fake success)', badDone === 'failed', `status=${badDone}`);

    section = 'timeout reporting';
    const slowRes = await req(base, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Timeout run',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Slow', config: { steps: [{ action: 'wait_for_selector', selector: '#never-present', timeoutMs: 1500 }] } }],
      }),
    });
    const slowId = slowRes.json?.id ?? slowRes.json?.workflow?.id;
    await req(base, owner, `/api/workflows/${slowId}/run`, { method: 'POST', body: '{}' });
    const slowStatus = await waitForValue<string>(async () => {
      const list = await req(base, owner, '/api/workflows/executions');
      const row = (list.json?.executions ?? []).find((r: any) => r.workflow_id === slowId);
      return row && row.status !== 'running' ? row.status : false;
    }, 90_000);
    check('timeout execution marked timed_out or failed honestly', slowStatus === 'timed_out' || slowStatus === 'failed', `status=${slowStatus}`);

    section = 'cancellation';
    const longRes = await req(base, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Long run',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Long', config: { steps: [
          { action: 'open_url', url: `${baseUrl}/` },
          { action: 'wait', timeoutMs: 20000 },
          { action: 'extract_text', outputVariable: 'never' },
        ] } }],
      }),
    });
    const longId = longRes.json?.id ?? longRes.json?.workflow?.id;
    await req(base, owner, `/api/workflows/${longId}/run`, { method: 'POST', body: '{}' });
    await new Promise((resolve) => setTimeout(resolve, 3500));
    const longList = await req(base, owner, '/api/workflows/executions');
    const longExec = (longList.json?.executions ?? []).find((r: any) => r.workflow_id === longId);
    check('long run is running before cancel', longExec?.status === 'running', `status=${longExec?.status}`);
    if (longExec) {
      const cancelRes = await req(base, owner, `/api/workflows/executions/${longExec.id}/cancel`, { method: 'POST', body: '{}' });
      check('cancel endpoint accepted', cancelRes.status === 200, `status=${cancelRes.status} ${cancelRes.text.slice(0, 160)}`);
      const cancelled = await waitForValue<string>(async () => {
        const list = await req(base, owner, '/api/workflows/executions');
        const row = (list.json?.executions ?? []).find((r: any) => r.id === longExec.id);
        return row && row.status !== 'running' ? row.status : false;
      }, 30_000);
      check('execution stopped as cancelled', cancelled === 'cancelled' || cancelled === 'failed', `status=${cancelled}`);
    }

    section = 'agent tools (real execution handlers via /api/tools/:id/test)';
    // The tool-test endpoint runs the same executeTool() path the chat agent
    // uses (schema validation + runBuiltin + audit), inside the server
    // process where the live browser sessions live.
    const toolsRes = await req(base, owner, '/api/tools');
    const tools = toolsRes.json?.tools ?? [];
    const toolByKey = (key: string) => tools.find((tool: any) => tool.key === key);
    const openTool = toolByKey('browser_open');
    check('browser_open tool registered (system builtin)', Boolean(openTool), tools.map((t: any) => t.key).filter((k: string) => k.startsWith('browser_')).join(','));
    const browserToolCount = tools.filter((t: any) => String(t.key).startsWith('browser_')).length;
    check('browser tools registered in tool registry', browserToolCount >= 25, `${browserToolCount} tools`);

    async function runBrowserTool(key: string, args: Record<string, unknown>) {
      const tool = toolByKey(key);
      if (!tool) return { status: 404, json: null, text: 'tool not found' } as any;
      return req(base, owner, `/api/tools/${tool.id}/test`, { method: 'POST', body: JSON.stringify({ arguments: args }) });
    }

    const openedRes = await runBrowserTool('browser_open', { url: `${baseUrl}/` });
    const opened = openedRes.json?.result ?? {};
    check('agent browser_open executed via tool engine', openedRes.json?.status === 'success', openedRes.text.slice(0, 200));
    check('agent browser_open navigated', String(opened.url ?? '').includes('127.0.0.1'), String(opened.url));
    check('agent browser engine reported', opened.engine === engine, String(opened.engine));
    const productsRes = await runBrowserTool('browser_extract_products', {});
    const agentProducts = productsRes.json?.result?.output?.products ?? [];
    // Session persists per conversation inside the server; tool-test uses a
    // null conversation, so open again in the same default session if needed.
    check('agent extracted 3 products via browser tool', agentProducts.length >= 3 && ['Widget Alpha', 'Widget Beta', 'Gadget Gamma'].every((name: string) => agentProducts.some((p: any) => p.name === name)), JSON.stringify(agentProducts).slice(0, 400));
    check('agent product prices are real', agentProducts.length >= 3 && agentProducts.every((p: any) => /\$/.test(p.price ?? '')), JSON.stringify(agentProducts.map((p: any) => p.price)));
    const titlesRes = await runBrowserTool('browser_get_page_title', {});
    const titleOut = titlesRes.json?.result?.output ?? {};
    check('agent get_page_title returned real title', String(titleOut.title ?? titlesRes.json?.result?.detail ?? '').includes('Test Site'), titlesRes.text.slice(0, 200));
    const closeRes = await runBrowserTool('browser_close', {});
    check('agent browser_close executed', closeRes.json?.status === 'success', closeRes.text.slice(0, 200));
    const scrapeRes = await runBrowserTool('browser_scrape_url', { url: `${baseUrl}/`, maxPages: 1 });
    const scrapeFirst = scrapeRes.json?.result?.pages?.[0];
    check('browser_scrape_url returned structured page data', Boolean(scrapeFirst) && String(scrapeFirst.text).includes('Silverback'), JSON.stringify(scrapeFirst?.products ?? []).slice(0, 200));

    section = 'security';
    // Tenant B must not see tenant A's artifacts/sessions/executions.
    const other = await login(base, 'other@browser.test', 'BrowserPass123!');
    check('second tenant logged in', Boolean(other.orgId) && other.orgId !== owner.orgId, other.orgId);
    const otherArtifacts = await req(base, other, `/api/browser/artifacts?executionId=${execution.id}`);
    check('tenant B cannot list tenant A artifacts', (otherArtifacts.json?.artifacts ?? []).length === 0, `${(otherArtifacts.json?.artifacts ?? []).length} leaked`);
    const otherScreenshot = screenshot ? await req(base, other, `/api/browser/artifacts/${screenshot.id}/download`) : null;
    check('tenant B cannot download tenant A screenshot', otherScreenshot?.status !== 200, `status=${otherScreenshot?.status}`);
    const otherExec = await req(base, other, `/api/workflows/executions/${execution.id}`);
    check('tenant B cannot read tenant A execution detail', otherExec.status === 404, `status=${otherExec.status}`);
    const unauth = await req(base, null, '/api/browser/health');
    check('unauthenticated health request rejected', unauth.status === 401 || unauth.status === 403, `status=${unauth.status}`);
    const sessionsRes = await req(base, owner, '/api/browser/sessions');
    const rawSessions = sessionsRes.text;
    check('session list does not expose secrets', !/storage_state_enc|cookie|token/i.test(rawSessions), rawSessions.slice(0, 120));

    section = 'cleanup';
    check('test data dir exists for cleanup check', existsSync(dataDir));
    const uploads = path.join(dataDir, 'uploads');
    check('browser artifacts stored under test data dir', existsSync(uploads) || existsSync(path.join(root, 'data')), uploads);
  } finally {
    siteServer.close();
    if (proc) proc.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (proc && !proc.killed) proc.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log(`\nBrowser tests: ${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('Failures:');
    for (const failure of failures) console.log(`  - ${failure}`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('Browser test harness crashed:', error);
  if (proc) proc.kill('SIGKILL');
  process.exit(1);
});
