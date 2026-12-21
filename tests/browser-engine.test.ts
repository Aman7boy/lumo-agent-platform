/**
 * Real Playwright tests for the upgraded Lumo browser automation platform:
 * websites + domain allowlists, multiple browser accounts, timezone schedules,
 * sensitive-action approvals, overview metrics, and the separate browser
 * worker service (execution, artifacts, agent tools, disconnection, recovery).
 *
 * Run:
 *   LD_LIBRARY_PATH=$PWD/vendor/playwright-libs BROWSER_ENGINES=firefox,chromium \
 *     npx tsx tests/browser-engine.test.ts
 */
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForValue<T>(fn: () => Promise<T | false | null | undefined>, timeoutMs = 60_000, stepMs = 500): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch {
      /* keep waiting */
    }
    await sleep(stepMs);
  }
  return null;
}

async function waitForUrl(url: string, timeoutMs = 60_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      /* keep waiting */
    }
    await sleep(300);
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Local test website                                                  */
/* ------------------------------------------------------------------ */

function startTestSite(): Promise<{ server: Server; baseUrl: string; port: number }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://test.local');
    const route = url.pathname;
    const html = (body: string, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Test Site</title><meta name="description" content="Lumo worker test site"></head><body>${body}</body></html>`);
    };
    if (route === '/' || route === '/index.html') {
      html(`
        <h1>Silverback Traders Catalog</h1>
        <section class="products">
          <div class="product-card"><h3>Widget Alpha</h3><span class="price">$19.99</span></div>
          <div class="product-card"><h3>Widget Beta</h3><span class="price">$29.50</span></div>
          <div class="product-card"><h3>Gadget Gamma</h3><span class="price">$42.00</span></div>
        </section>
        <a href="/form">Form</a> <a href="/table">Table</a>`);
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
        <button id="delete" type="button">Delete record</button>`);
    } else if (route === '/result') {
      html(`<h1>Results for ${url.searchParams.get('q') ?? ''}</h1><p>You searched successfully.</p>`);
    } else if (route === '/table') {
      html(`<h1>Data</h1><table><thead><tr><th>SKU</th><th>Price</th></tr></thead><tbody>
        <tr><td>A1</td><td>10</td></tr><tr><td>B2</td><td>20</td></tr></tbody></table>`);
    } else if (route === '/download') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="invoice.txt"' });
      res.end('WORKER INVOICE CONTENT 98765\n');
    } else if (route === '/download-page') {
      html(`<h1>Files</h1><a id="dl" href="/download">Download invoice</a>`);
    } else {
      html('<h1>Not found</h1>', 404);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, port });
    });
  });
}

/* ------------------------------------------------------------------ */
/* Process helpers                                                     */
/* ------------------------------------------------------------------ */

const procs: Array<ReturnType<typeof spawn>> = [];
const tempDirs: string[] = [];

function spawnServer(name: string, entry: string, port: number, extraEnv: Record<string, string>) {
  const dataDir = mkdtempSync(path.join(tmpdir(), `lumo-${name}-`));
  tempDirs.push(dataDir);
  const proc = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DATABASE_URL: '',
      SSRF_ALLOW_PRIVATE: '1',
      BROWSER_ALLOW_TEST_SITE: '1',
      SESSION_SECRET: 'browser-engine-test-session-secret-32!!',
      MASTER_KEY: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64'),
      OPENAI_API_KEY: '',
      OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
      OPENAI_MODEL: 'test-model',
      JOBS_POLL_MS: '350',
      ...extraEnv,
      PORT: String(port),
      APP_URL: `http://127.0.0.1:${port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(proc);
  proc.stdout?.on('data', (d: Buffer) => process.env.DEBUG_SERVER && process.stdout.write(`[${name}] ${d}`));
  proc.stderr?.on('data', (d: Buffer) => process.env.DEBUG_SERVER && process.stderr.write(`[${name}-err] ${d}`));
  return proc;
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
  if (session?.csrf && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(init.method ?? 'GET')) headers['x-csrf-token'] = session.csrf;
  const res = await fetch(`${base}${pathName}`, { ...init, headers, redirect: 'manual' });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function login(base: string, email: string, password: string): Promise<Session> {
  let res = await req(base, null, '/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  if (res.status !== 200) {
    res = await req(base, null, '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name: email.split('@')[0], email, password, workspaceName: `${email} Org` }),
    });
    if (res.status !== 200 && res.status !== 201) throw new Error(`register/login failed ${res.status}: ${res.text.slice(0, 300)}`);
  }
  const rawCookies: string[] =
    typeof (res.headers as any).getSetCookie === 'function' ? (res.headers as any).getSetCookie() : [res.headers.get('set-cookie') ?? ''];
  const cookie = rawCookies.map((value: string) => value.split(';')[0]).filter(Boolean).join('; ');
  const me = await req(base, { cookie, orgId: '', userId: '', csrf: '' }, '/api/auth/me');
  const user = me.json?.user ?? {};
  const orgId = me.json?.currentOrg?.id ?? me.json?.workspaces?.[0]?.id ?? me.json?.currentOrgId ?? res.json?.currentOrgId ?? '';
  return { cookie, orgId, userId: user.id ?? '', csrf: me.json?.csrfToken ?? res.json?.csrfToken ?? '' };
}

async function runWorkflowAndWait(base: string, session: Session, workflowId: string, timeoutMs = 120_000): Promise<any> {
  await req(base, session, `/api/workflows/${workflowId}/run`, { method: 'POST', body: '{}' });
  return waitForValue(async () => {
    const list = await req(base, session, '/api/workflows/executions');
    const row = (list.json?.executions ?? []).find((item: any) => item.workflow_id === workflowId);
    if (!row) return false;
    if (row.status === 'running' || row.status === 'queued') return false;
    return row;
  }, timeoutMs);
}

function localTimeParts(iso: string, timezone: string): { weekday: string; hour: string; minute: string; day: string } {
  const date = new Date(iso);
  const parts: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return { weekday: parts.weekday ?? '', hour: parts.hour ?? '', minute: parts.minute ?? '', day: parts.day ?? '' };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  const { server: siteServer, baseUrl, port: sitePort } = await startTestSite();
  console.log(`Test site: ${baseUrl}`);
  const engines = process.env.BROWSER_ENGINES ?? 'firefox,chromium';

  try {
    /* ============================ LOCAL INSTANCE ============================ */
    const PORT_A = 4321;
    const baseA = `http://127.0.0.1:${PORT_A}`;
    spawnServer('appA', 'server/index.ts', PORT_A, {
      BROWSER_ENGINES: engines,
      BROWSER_ORG_DAILY_RUN_LIMIT: '200',
      BROWSER_ORG_MAX_CONCURRENCY: '2',
      BROWSER_MAX_CONCURRENCY: '2',
      PLATFORM_OWNER_EMAIL: 'engine-owner@browser.test',
    });

    section = 'boot & health';
    check('local app server boots', await waitForUrl(`${baseA}/api/health/live`, 90_000));
    const owner = await login(baseA, 'engine-owner@browser.test', 'BrowserPass123!');
    check('owner logged in', Boolean(owner.orgId), `org=${owner.orgId}`);
    const healthA = await req(baseA, owner, '/api/browser/health');
    const healthAJson = healthA.json ?? {};
    check('real browser engine available', healthAJson.status === 'available' && Boolean(healthAJson.activeEngine), `${healthAJson.activeEngine} ${healthAJson.activeVersion ?? ''}`);

    section = 'website management';
    const dotCom = await req(baseA, owner, '/api/browser/websites', {
      method: 'POST',
      body: JSON.stringify({ name: 'Local Test Site', url: `${baseUrl}/`, category: 'business', allowedDomains: ['127.0.0.1'], defaultTimeoutMs: 20000 }),
    });
    const siteA = dotCom.json?.id;
    check('website registered', dotCom.status === 201 && Boolean(siteA), `status=${dotCom.status} ${dotCom.text.slice(0, 160)}`);
    const otherSiteRes = await req(baseA, owner, '/api/browser/websites', {
      method: 'POST',
      body: JSON.stringify({ name: 'Example only', url: 'https://example.com', allowedDomains: ['example.com'], loginRequired: true }),
    });
    const siteB = otherSiteRes.json?.id;
    check('second website registered with own allowlist', otherSiteRes.status === 201 && Boolean(siteB));
    const renameRes = await req(baseA, owner, `/api/browser/websites/${siteA}`, { method: 'PATCH', body: JSON.stringify({ name: 'Local Test Site (Portal)' }) });
    check('website updated', renameRes.status === 200 && renameRes.json?.website?.name === 'Local Test Site (Portal)', `status=${renameRes.status}`);
    const badWebsite = await req(baseA, owner, '/api/browser/websites', { method: 'POST', body: JSON.stringify({ name: 'Internal', url: 'http://169.254.169.254/latest/meta-data' }) });
    check('metadata endpoint rejected as website', badWebsite.status === 400, `status=${badWebsite.status}`);
    const siteList = await req(baseA, owner, '/api/browser/websites');
    const listedSite = (siteList.json?.websites ?? []).find((w: any) => w.id === siteA);
    check('website list exposes session status and allowlist', listedSite?.sessionStatus === 'no_account' && listedSite?.allowedDomains?.includes('127.0.0.1'), JSON.stringify(listedSite?.allowedDomains));

    section = 'browser accounts (multiple per website)';
    const account1Res = await req(baseA, owner, '/api/browser/sessions', {
      method: 'POST',
      body: JSON.stringify({ name: 'Company portal', accountLabel: 'Company', websiteId: siteA, loginUrl: `${baseUrl}/form` }),
    });
    const account1 = account1Res.json?.id;
    const account2Res = await req(baseA, owner, '/api/browser/sessions', {
      method: 'POST',
      body: JSON.stringify({ name: 'Personal portal', accountLabel: 'Personal', websiteId: siteA }),
    });
    const account2 = account2Res.json?.id;
    check('two accounts created for the same website', account1Res.status === 201 && account2Res.status === 201 && account1 !== account2);
    const accountsList = await req(baseA, owner, '/api/browser/sessions');
    const accounts = accountsList.json?.sessions ?? [];
    const account1Row = accounts.find((row: any) => row.id === account1);
    check('account list shows website, label and safe metadata only', account1Row?.websiteName === 'Local Test Site (Portal)' && account1Row?.accountLabel === 'Company' && !('storage_state_enc' in (account1Row ?? {})) && !('storageState' in (account1Row ?? {})));
    check('new accounts are pending with no saved secret state', account1Row?.status === 'pending' && account1Row?.hasSavedState === false);

    const conflictWorkflow = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Account workflow',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Open with account', config: { websiteId: siteA, sessionId: account1, steps: [{ action: 'open_url', url: `${baseUrl}/table` }, { action: 'extract_tables', outputVariable: 'tables' }] } }],
      }),
    });
    check('workflow with website + account created', conflictWorkflow.status === 201, conflictWorkflow.text.slice(0, 160));
    const accountRun = await runWorkflowAndWait(baseA, owner, conflictWorkflow.json?.id);
    check('workflow using pending authorized account runs', accountRun?.status === 'success', `status=${accountRun?.status} error=${accountRun?.error ?? ''}`);
    check('execution monitoring records browser account', accountRun?.browser_account_id === account1, String(accountRun?.browser_account_id));

    const disconnectRes = await req(baseA, owner, `/api/browser/sessions/${account1}/disconnect`, { method: 'POST', body: '{}' });
    check('account disconnect accepted', disconnectRes.status === 200 && disconnectRes.json?.status === 'revoked');
    const verifyRevoked = await req(baseA, owner, `/api/browser/sessions/${account1}/verify`, { method: 'POST', body: '{}' });
    check('revoked account cannot be used until reconnect', verifyRevoked.status === 400, `status=${verifyRevoked.status}`);
    const reconnectRes = await req(baseA, owner, `/api/browser/sessions/${account1}/reconnect`, {
      method: 'POST',
      body: JSON.stringify({ storageState: { cookies: [], origins: [] } }),
    });
    check('reconnect imports state and verifies with a real browser', reconnectRes.status === 200 && reconnectRes.json?.verified === true, `status=${reconnectRes.status} ${JSON.stringify(reconnectRes.json)} engine=${reconnectRes.json?.engine}`);
    const verifyActive = await req(baseA, owner, `/api/browser/sessions/${account1}/verify`, { method: 'POST', body: '{}' });
    check('verified account becomes active for real', verifyActive.json?.verified === true && verifyActive.json?.status === 'active');
    const siteListAfter = await req(baseA, owner, '/api/browser/websites');
    const listedAfter = (siteListAfter.json?.websites ?? []).find((w: any) => w.id === siteA);
    check('website session status reflects connected account', listedAfter?.sessionStatus === 'connected' && listedAfter?.activeAccountCount === 1, `status=${listedAfter?.sessionStatus}`);
    const deleteAccount2 = await req(baseA, owner, `/api/browser/sessions/${account2}`, { method: 'DELETE' });
    check('browser account deleted', deleteAccount2.status === 200);

    const secondTenant = await login(baseA, 'other-tenant@browser.test', 'BrowserPass123!');
    const otherSites = await req(baseA, secondTenant, '/api/browser/websites');
    check('tenant B cannot list tenant A websites', (otherSites.json?.websites ?? []).length === 0, `${(otherSites.json?.websites ?? []).length} leaked`);
    const otherSitePatch = await req(baseA, secondTenant, `/api/browser/websites/${siteA}`, { method: 'PATCH', body: JSON.stringify({ name: 'Hijack' }) });
    check('tenant B cannot edit tenant A website', otherSitePatch.status === 404, `status=${otherSitePatch.status}`);
    const otherAccounts = await req(baseA, secondTenant, '/api/browser/sessions');
    check('tenant B cannot list tenant A accounts', (otherAccounts.json?.sessions ?? []).length === 0);
    const otherVerify = await req(baseA, secondTenant, `/api/browser/sessions/${account1}/verify`, { method: 'POST', body: '{}' });
    check('tenant B cannot verify tenant A account', otherVerify.status === 404, `status=${otherVerify.status}`);

    section = 'website domain allowlist enforcement';
    const blockedWorkflowRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Blocked by allowlist',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Navigate', config: { websiteId: siteB, steps: [{ action: 'open_url', url: `${baseUrl}/` }] } }],
      }),
    });
    const blockedRun = await runWorkflowAndWait(baseA, owner, blockedWorkflowRes.json?.id);
    check('navigation outside allowed domains is blocked', blockedRun?.status === 'failed' && String(blockedRun?.error ?? '').includes('allowed domains'), `status=${blockedRun?.status} error=${String(blockedRun?.error ?? '').slice(0, 120)}`);
    const localhostWorkflowRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Blocked subdomain mismatch',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Navigate', config: { websiteId: siteA, steps: [{ action: 'open_url', url: `http://localhost:${sitePort}/table` }] } }],
      }),
    });
    const localhostRun = await runWorkflowAndWait(baseA, owner, localhostWorkflowRes.json?.id);
    check('different hostname is blocked even on the same port', localhostRun?.status === 'failed' && String(localhostRun?.error ?? '').includes('allowed domains'), `status=${localhostRun?.status}`);
    const allowedWorkflowRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Allowed by allowlist',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Navigate', config: { websiteId: siteA, steps: [{ action: 'open_url', url: `${baseUrl}/table` }, { action: 'extract_tables', outputVariable: 'tables' }] } }],
      }),
    });
    const allowedRun = await runWorkflowAndWait(baseA, owner, allowedWorkflowRes.json?.id);
    check('navigation inside allowed domains succeeds in a real browser', allowedRun?.status === 'success', `status=${allowedRun?.status} error=${allowedRun?.error ?? ''}`);

    section = 'timezone-aware schedules';
    const dailyRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: 'Daily report', triggerType: 'schedule', triggerConfig: { scheduleType: 'daily', time: '09:30', timezone: 'America/New_York' }, isEnabled: true, steps: [{ type: 'browser', name: 'Noop', config: { steps: [{ action: 'open_url', url: `${baseUrl}/` }] } }] }),
    });
    const dailyNext = dailyRes.json?.nextRunAt as string | null | undefined;
    const dailyParts = dailyNext ? localTimeParts(dailyNext, 'America/New_York') : null;
    check('daily schedule computes next run in its timezone', dailyRes.status === 201 && Boolean(dailyNext) && dailyParts?.hour === '09' && dailyParts?.minute === '30' && new Date(dailyNext!).getTime() > Date.now(), `${dailyNext} → ${JSON.stringify(dailyParts)}`);
    const weeklyRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: 'Weekly report', triggerType: 'schedule', triggerConfig: { scheduleType: 'weekly', time: '08:00', timezone: 'Europe/Berlin', daysOfWeek: [1, 3] }, isEnabled: true, steps: [{ type: 'browser', name: 'Noop', config: { steps: [{ action: 'open_url', url: `${baseUrl}/` }] } }] }),
    });
    const weeklyNext = weeklyRes.json?.nextRunAt as string;
    const weeklyParts = weeklyNext ? localTimeParts(weeklyNext, 'Europe/Berlin') : null;
    check('weekly schedule lands on an allowed weekday', weeklyRes.status === 201 && ['Mon', 'Wed'].includes(weeklyParts?.weekday ?? '') && weeklyParts?.hour === '08' && weeklyParts?.minute === '00', `${weeklyNext} → ${JSON.stringify(weeklyParts)}`);
    const monthlyRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: 'Monthly report', triggerType: 'schedule', triggerConfig: { scheduleType: 'monthly', time: '10:15', timezone: 'UTC', dayOfMonth: 31 }, isEnabled: true, steps: [{ type: 'browser', name: 'Noop', config: { steps: [{ action: 'open_url', url: `${baseUrl}/` }] } }] }),
    });
    const monthlyNext = monthlyRes.json?.nextRunAt as string;
    const monthlyDate = new Date(monthlyNext);
    check('monthly schedule handles day 31 and time', monthlyRes.status === 201 && monthlyDate.getUTCDate() === 31 && monthlyDate.getUTCHours() === 10 && monthlyDate.getUTCMinutes() === 15, `${monthlyNext}`);
    const badTz = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: 'Bad tz', triggerType: 'schedule', triggerConfig: { scheduleType: 'daily', time: '09:00', timezone: 'Mars/Olympus' }, isEnabled: true, steps: [{ type: 'browser', name: 'Noop', config: { steps: [{ action: 'open_url', url: `${baseUrl}/` }] } }] }),
    });
    check('invalid timezone rejected', badTz.status === 400, `status=${badTz.status}`);
    const pauseRes = await req(baseA, owner, `/api/workflows/${dailyRes.json?.id}`, { method: 'PATCH', body: JSON.stringify({ isEnabled: false }) });
    check('pausing a schedule clears its next run', pauseRes.status === 200 && pauseRes.json?.workflow?.nextRunAt === null, `nextRunAt=${pauseRes.json?.workflow?.nextRunAt}`);
    const resumeRes = await req(baseA, owner, `/api/workflows/${dailyRes.json?.id}`, { method: 'PATCH', body: JSON.stringify({ isEnabled: true }) });
    const resumedNext = resumeRes.json?.workflow?.nextRunAt;
    check('resuming recomputes the next run', resumeRes.status === 200 && Boolean(resumedNext) && localTimeParts(resumedNext, 'America/New_York').hour === '09', String(resumedNext));

    section = 'sensitive action approvals';
    const submitRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Submit form with approval',
        triggerType: 'manual',
        isEnabled: false,
        steps: [
          {
            type: 'browser',
            name: 'Browser automation',
            config: {
              websiteId: siteA,
              sessionId: account1,
              steps: [
                { action: 'open_url', url: `${baseUrl}/form` },
                { action: 'fill', selector: '#q', value: 'widgets' },
                { action: 'select_option', selector: '#category', value: 'widgets' },
                { action: 'check', selector: '#agree' },
                { action: 'submit', selector: '#go' },
                { action: 'assert_text', expected: 'You searched successfully.', outputVariable: 'resultText' },
              ],
            },
          },
        ],
      }),
    });
    check('workflow with submit created', submitRes.status === 201, submitRes.text.slice(0, 160));
    const submitWorkflowId = submitRes.json?.id;
    await req(baseA, owner, `/api/workflows/${submitWorkflowId}/run`, { method: 'POST', body: '{}' });
    const waiting = await waitForValue(async () => {
      const list = await req(baseA, owner, '/api/workflows/executions');
      const row = (list.json?.executions ?? []).find((item: any) => item.workflow_id === submitWorkflowId);
      return row && row.status === 'waiting_for_approval' ? row : false;
    }, 60_000);
    check('submit action pauses the run for approval', Boolean(waiting), `status=${waiting?.status ?? 'not reached'}`);
    const approvalList = await req(baseA, owner, '/api/workflows/approvals');
    const pending = (approvalList.json?.approvals ?? []).find((row: any) => row.execution_id === waiting?.id && row.status === 'pending');
    check('approval request recorded with action and reason', Boolean(pending) && pending.action === 'submit' && String(pending.reason).length > 5, pending ? `${pending.action}: ${pending.reason}` : 'none');
    check('waiting execution log shows the approval gate', (waiting?.log ?? []).some((entry: any) => entry.status === 'waiting_for_approval'));
    const secondTenantApprove = await req(baseA, secondTenant, `/api/workflows/approvals/${pending?.id}/approve`, { method: 'POST', body: '{}' });
    check('another tenant cannot approve', secondTenantApprove.status === 404, `status=${secondTenantApprove.status}`);
    const approveRes = await req(baseA, owner, `/api/workflows/approvals/${pending?.id}/approve`, { method: 'POST', body: '{}' });
    check('approval accepted and resumes the run', approveRes.status === 200 && approveRes.json?.approved === true && approveRes.json?.queued === true, approveRes.text.slice(0, 200));
    const afterApprove = await waitForValue(async () => {
      const list = await req(baseA, owner, '/api/workflows/executions');
      const row = (list.json?.executions ?? []).find((item: any) => item.id === waiting?.id);
      return row && row.status !== 'waiting_for_approval' && row.status !== 'running' && row.status !== 'queued' ? row : false;
    }, 120_000);
    check('approved run completes in a real browser', afterApprove?.status === 'success', `status=${afterApprove?.status} error=${afterApprove?.error ?? ''}`);
    const browserEntry = (afterApprove?.log ?? []).find((entry: any) => entry.type === 'browser' && entry.status === 'ok');
    check('all browser steps ran after approval', browserEntry?.browserSteps?.length === 6 && browserEntry?.browserSteps?.every((step: any) => step.status === 'ok'), `${browserEntry?.browserSteps?.length ?? 0}/6`);
    check('submitted form reached the result page', String(browserEntry?.outputs?.resultText ?? '').includes('You searched successfully.'), String(browserEntry?.outputs?.resultText ?? '').slice(0, 120));
    const approvalsAfter = await req(baseA, owner, '/api/workflows/approvals');
    check('approval is decided once and no longer pending', (approvalsAfter.json?.approvals ?? []).every((row: any) => row.execution_id !== waiting?.id || row.status === 'approved'));

    const rejectRes = await req(baseA, owner, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Delete record needs approval',
        triggerType: 'manual',
        isEnabled: false,
        steps: [{ type: 'browser', name: 'Delete step', config: { websiteId: siteA, steps: [{ action: 'open_url', url: `${baseUrl}/form` }, { action: 'click', selector: '#delete', text: 'Delete record' }] } }],
      }),
    });
    const rejectWfId = rejectRes.json?.id;
    await req(baseA, owner, `/api/workflows/${rejectWfId}/run`, { method: 'POST', body: '{}' });
    const waitingReject = await waitForValue(async () => {
      const list = await req(baseA, owner, '/api/workflows/executions');
      const row = (list.json?.executions ?? []).find((item: any) => item.workflow_id === rejectWfId);
      return row && row.status === 'waiting_for_approval' ? row : false;
    }, 60_000);
    const rejectApprovals = await req(baseA, owner, '/api/workflows/approvals');
    const pendingReject = (rejectApprovals.json?.approvals ?? []).find((row: any) => row.execution_id === waitingReject?.id && row.status === 'pending');
    check('delete-like click is detected as sensitive', Boolean(waitingReject) && Boolean(pendingReject) && String(pendingReject?.reason ?? '').toLowerCase().includes('delete'), pendingReject?.reason ?? 'none');
    const rejectDecision = await req(baseA, owner, `/api/workflows/approvals/${pendingReject?.id}/reject`, { method: 'POST', body: '{}' });
    const afterReject = await waitForValue(async () => {
      const list = await req(baseA, owner, '/api/workflows/executions');
      const row = (list.json?.executions ?? []).find((item: any) => item.id === waitingReject?.id);
      return row && row.status === 'cancelled' ? row : false;
    }, 30_000);
    check('reject cancels the run without executing the browser', rejectDecision.status === 200 && afterReject?.status === 'cancelled' && !(afterReject?.log ?? []).some((entry: any) => entry.type === 'browser' && entry.status === 'ok'), `status=${afterReject?.status}`);

    section = 'overview metrics';
    const overviewRes = await req(baseA, owner, '/api/browser/overview');
    const ov = overviewRes.json ?? {};
    check('overview returns real database metrics', overviewRes.status === 200 && ov.totalAutomations >= 7 && ov.completedExecutions >= 2 && ov.failedExecutions >= 2 && ov.scheduledAutomations >= 3, JSON.stringify({ total: ov.totalAutomations, done: ov.completedExecutions, failed: ov.failedExecutions, scheduled: ov.scheduledAutomations }));
    check('overview includes usage, limits and recent activity', ov.usage?.runsToday >= 5 && ov.usage?.dailyLimit === 200 && Array.isArray(ov.recentActivity) && ov.recentActivity.length > 0, JSON.stringify(ov.usage));
    check('pending approvals count is accurate after decisions', ov.pendingApprovals === 0, `pending=${ov.pendingApprovals}`);

    /* ============================ WORKER INSTANCE =========================== */
    section = 'browser worker service';
    const WORKER_PORT = 4433;
    const WORKER_TOKEN = 'worker-secret-token-1234567890';
    const workerBase = `http://127.0.0.1:${WORKER_PORT}`;
    const PORT_B = 4322;
    const baseB = `http://127.0.0.1:${PORT_B}`;
    const workerEnv = {
      BROWSER_WORKER_TOKEN: WORKER_TOKEN,
      BROWSER_WORKER_PORT: String(WORKER_PORT),
      BROWSER_WORKER_HOST: '127.0.0.1',
      BROWSER_WORKER_STANDALONE: '1',
      BROWSER_ENGINES: engines,
    };
    let workerProc = spawnServer('worker', 'server/worker/browser-worker.ts', WORKER_PORT, workerEnv);
    check('worker process starts', await waitForUrl(`${workerBase}/v1/health/live`, 60_000));
    const unauthWorker = await fetch(`${workerBase}/v1/health`);
    check('worker rejects unauthenticated requests', unauthWorker.status === 401, `status=${unauthWorker.status}`);
    const badTokenWorker = await fetch(`${workerBase}/v1/health`, { headers: { authorization: 'Bearer wrong-token' } });
    check('worker rejects a wrong token', badTokenWorker.status === 401, `status=${badTokenWorker.status}`);
    const authHealth = await fetch(`${workerBase}/v1/health`, { headers: { authorization: `Bearer ${WORKER_TOKEN}` } });
    const authHealthJson: any = await authHealth.json().catch(() => ({}));
    check('worker health reports a real available engine', authHealth.status === 200 && authHealthJson.status === 'available' && Boolean(authHealthJson.activeEngine), `${authHealthJson.activeEngine} ${authHealthJson.activeVersion ?? ''}`);

    spawnServer('appB', 'server/index.ts', PORT_B, {
      BROWSER_ENGINES: engines,
      BROWSER_WORKER_URL: workerBase,
      BROWSER_WORKER_TOKEN: WORKER_TOKEN,
      PLATFORM_OWNER_EMAIL: 'worker-owner@browser.test',
    });
    check('backend with worker URL boots', await waitForUrl(`${baseB}/api/health/live`, 90_000));
    const ownerB = await login(baseB, 'worker-owner@browser.test', 'BrowserPass123!');
    const healthB = await req(baseB, ownerB, '/api/browser/health');
    const hb = healthB.json ?? {};
    check('backend health routes through the worker', hb.status === 'available' && hb.runtime?.adapter === 'playwright_worker' && hb.worker?.connected === true, JSON.stringify({ status: hb.status, adapter: hb.runtime?.adapter, engine: hb.activeEngine, worker: hb.worker }));

    const workerWfRes = await req(baseB, ownerB, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Worker E2E',
        triggerType: 'manual',
        isEnabled: false,
        steps: [
          {
            type: 'browser',
            name: 'Browse via worker',
            config: {
              steps: [
                { action: 'open_url', url: `${baseUrl}/` },
                { action: 'extract_products', outputVariable: 'products' },
                { action: 'screenshot', outputVariable: 'homeShot', fullPage: true },
                { action: 'open_url', url: `${baseUrl}/download-page` },
                { action: 'download_file', selector: '#dl', outputVariable: 'invoice' },
                { action: 'open_url', url: `${baseUrl}/table` },
                { action: 'extract_tables', outputVariable: 'tables' },
              ],
            },
          },
        ],
      }),
    });
    const workerRun = await runWorkflowAndWait(baseB, ownerB, workerWfRes.json?.id, 140_000);
    check('workflow executes on the real remote worker', workerRun?.status === 'success', `status=${workerRun?.status} error=${workerRun?.error ?? ''}`);
    const workerEntry = (workerRun?.log ?? []).find((entry: any) => entry.type === 'browser' && entry.status === 'ok');
    check('worker run reports the real engine', workerEntry?.engine === authHealthJson.activeEngine, String(workerEntry?.engine));
    const workerProducts = workerEntry?.outputs?.products ?? [];
    check('worker extracted real products', workerProducts.length >= 3 && workerProducts.some((p: any) => p.name === 'Widget Alpha' && String(p.price).includes('$19.99')), JSON.stringify(workerProducts).slice(0, 200));
    check('worker extracted real table', workerEntry?.outputs?.tables?.[0]?.[1]?.[0] === 'A1', JSON.stringify(workerEntry?.outputs?.tables ?? []).slice(0, 120));
    const workerArtifactsRes = await req(baseB, ownerB, `/api/browser/artifacts?executionId=${workerRun?.id}`);
    const workerArtifacts = workerArtifactsRes.json?.artifacts ?? [];
    const workerShot = workerArtifacts.find((a: any) => a.kind === 'screenshot');
    const workerDownload = workerArtifacts.find((a: any) => a.kind === 'download');
    check('backend persisted worker screenshot and download artifacts', Boolean(workerShot) && Boolean(workerDownload), `${workerArtifacts.length} artifacts`);
    const workerStepResults = workerEntry?.browserSteps ?? [];
    check('worker step results link persisted artifact ids', workerStepResults.some((s: any) => s.screenshotArtifactId === workerShot?.id) && workerStepResults.some((s: any) => s.downloadArtifactId === workerDownload?.id));
    if (workerShot) {
      const dl = await fetch(`${baseB}/api/browser/artifacts/${workerShot.id}/download`, { headers: { cookie: ownerB.cookie } });
      const buf = Buffer.from(await dl.arrayBuffer());
      check('worker screenshot downloads as a real PNG', buf.length > 1000 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), `${buf.length} bytes`);
    }
    if (workerDownload) {
      const dl = await fetch(`${baseB}/api/browser/artifacts/${workerDownload.id}/download`, { headers: { cookie: ownerB.cookie } });
      const text = await dl.text();
      check('worker download has real file content', text.includes('WORKER INVOICE CONTENT 98765'), text.slice(0, 60));
    }
    const workerExtracted = await req(baseB, ownerB, `/api/browser/extracted?executionId=${workerRun?.id}`);
    check('worker extractions are stored in the backend database', (workerExtracted.json?.extracted ?? []).length >= 2, `${(workerExtracted.json?.extracted ?? []).length} rows`);

    section = 'agent tools through the worker';
    const toolsRes = await req(baseB, ownerB, '/api/tools');
    const toolByKey = (key: string) => (toolsRes.json?.tools ?? []).find((tool: any) => tool.key === key);
    const runBrowserTool = (key: string, args: Record<string, unknown>) => {
      const tool = toolByKey(key);
      if (!tool) return Promise.resolve({ status: 404, json: null, text: 'tool not found' } as any);
      return req(baseB, ownerB, `/api/tools/${tool.id}/test`, { method: 'POST', body: JSON.stringify({ arguments: args }) });
    };
    const openRes = await runBrowserTool('browser_open', { url: `${baseUrl}/` });
    check('agent browser_open executed through the worker', openRes.json?.status === 'success' && String(openRes.json?.result?.url ?? '').includes('127.0.0.1') && openRes.json?.result?.engine === authHealthJson.activeEngine, openRes.text.slice(0, 200));
    const agentProductsRes = await runBrowserTool('browser_extract_products', {});
    const agentProducts = agentProductsRes.json?.result?.output?.products ?? [];
    check('agent extracted products through the worker', agentProducts.length >= 3 && agentProducts.some((p: any) => p.name === 'Widget Beta'), JSON.stringify(agentProducts).slice(0, 200));
    const closeRes = await runBrowserTool('browser_close', {});
    check('agent closed the worker session', closeRes.json?.status === 'success');

    const tenantB2 = await login(baseB, 'worker-tenant2@browser.test', 'BrowserPass123!');
    const leakArtifacts = await req(baseB, tenantB2, `/api/browser/artifacts?executionId=${workerRun?.id}`);
    check('tenant isolation holds for worker artifacts', (leakArtifacts.json?.artifacts ?? []).length === 0);
    const leakExec = await req(baseB, tenantB2, `/api/workflows/executions/${workerRun?.id}`);
    check('tenant isolation holds for worker executions', leakExec.status === 404, `status=${leakExec.status}`);

    section = 'worker disconnection and recovery';
    workerProc.kill('SIGTERM');
    await waitForValue(async () => workerProc.exitCode !== null || workerProc.killed, 15_000);
    await sleep(500);
    const downHealth = await req(baseB, ownerB, '/api/browser/health?probe=1');
    check('backend reports worker unavailable when it is down', downHealth.json?.status === 'unavailable' && downHealth.json?.worker?.connected === false, JSON.stringify({ status: downHealth.json?.status, worker: downHealth.json?.worker }));
    const downWfRes = await req(baseB, ownerB, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: 'Worker down', triggerType: 'manual', isEnabled: false, steps: [{ type: 'browser', name: 'Open', config: { steps: [{ action: 'open_url', url: `${baseUrl}/` }] } }] }),
    });
    const downRunStart = Date.now();
    const downRun = await runWorkflowAndWait(baseB, ownerB, downWfRes.json?.id, 30_000);
    check('run fails honestly when the worker is down', downRun?.status === 'failed' && String(downRun?.error ?? '').toLowerCase().includes('worker'), `status=${downRun?.status} error=${String(downRun?.error ?? '').slice(0, 140)} in ${Date.now() - downRunStart}ms`);
    workerProc = spawnServer('worker2', 'server/worker/browser-worker.ts', WORKER_PORT, workerEnv);
    check('worker restarts', await waitForUrl(`${workerBase}/v1/health/live`, 60_000));
    CheckRecovery: {
      const healthAfter = await waitForValue(async () => {
        const res = await req(baseB, ownerB, '/api/browser/health?probe=1');
        return res.json?.status === 'available' ? res.json : false;
      }, 45_000);
      check('backend recovers when the worker returns', Boolean(healthAfter) && healthAfter?.worker?.connected === true, `status=${healthAfter?.status ?? 'unavailable'}`);
    }
    const recoveryWfRes = await req(baseB, ownerB, '/api/workflows', {
      method: 'POST',
      body: JSON.stringify({ name: 'Recovery run', triggerType: 'manual', isEnabled: false, steps: [{ type: 'browser', name: 'Open', config: { steps: [{ action: 'open_url', url: `${baseUrl}/table` }, { action: 'assert_title', expected: 'Test Site' }] } }] }),
    });
    const recoveryRun = await runWorkflowAndWait(baseB, ownerB, recoveryWfRes.json?.id, 90_000);
    check('automation succeeds again after worker recovery', recoveryRun?.status === 'success', `status=${recoveryRun?.status} error=${recoveryRun?.error ?? ''}`);

    if (process.env.DEBUG_SERVER) {
      console.log('\nDebug mode kept servers running briefly.');
    }
  } finally {
    for (const proc of procs) {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* already stopped */
      }
    }
    siteServer.close();
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  console.log(`\nBrowser engine tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('Failures:');
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('Test harness error:', error);
  process.exit(1);
});
