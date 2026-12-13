/**
 * Real multi-channel delivery tests: private links, widget, identity mapping,
 * approvals, tenant isolation and honest provider failures.
 *
 * Run: npx tsx tests/delivery.test.ts
 *
 * The AI model is a local OpenAI-compatible stub so the test is deterministic.
 * Every Lumo component under test (gateway, deployment, identity, runtime,
 * tool execution, DB, approvals) is the real application code.
 */
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyWhatsAppSignature } from '../server/services/whatsapp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(path.join(tmpdir(), 'lumo-delivery-test-'));
const PORT = 4321;
const BASE = `http://127.0.0.1:${PORT}`;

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

function log(name: string) {
  section = name;
  console.log(`\n[${name}]`);
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 90_000, stepMs = 400): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await fn()) return true;
    } catch {
      /* keep waiting */
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return false;
}

/* ------------------------------ mock model ------------------------------ */

const echoHits: string[] = [];
const modelServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'delivery-mock', object: 'model' }] }));
      return;
    }
    if (req.url?.includes('/echo')) {
      echoHits.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echoed: body }));
      return;
    }
    if (req.url?.includes('/chat/completions')) {
      const messages: any[] = body.messages ?? [];
      const lastUser = [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
      const toolNames = (body.tools ?? []).map((tool: any) => tool.function?.name).filter(Boolean);
      const usedTool = messages.some((message) => message.role === 'tool');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (/lookup/i.test(String(lastUser)) && toolNames.length && !usedTool) {
        send({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${Date.now()}`,
                    type: 'function',
                    function: { name: toolNames[0], arguments: JSON.stringify({ q: 'invoice 77' }) },
                  },
                ],
              },
            },
          ],
        });
      } else {
        const text = usedTool
          ? 'The tool finished and the invoice is ready.'
          : `Channel reply about: ${String(lastUser).slice(0, 100)}`;
        for (const word of text.split(' ')) send({ choices: [{ delta: { content: `${word} ` } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 12 } });
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
});

/* ------------------------------- app server ----------------------------- */

let proc: ReturnType<typeof spawn> | null = null;

async function startApp() {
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
      SESSION_SECRET: 'delivery-test-session-secret-32chars!',
      MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
      APP_URL: BASE,
      RESEND_API_KEY: '',
      OPENAI_API_KEY: '',
      JOBS_POLL_MS: '400',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (data: Buffer) => process.env.DEBUG_SERVER && process.stdout.write(`[server] ${data}`));
  proc.stderr?.on('data', (data: Buffer) => process.env.DEBUG_SERVER && process.stderr.write(`[server-err] ${data}`));
  const up = await waitFor(async () => (await fetch(`${BASE}/api/health/live`).catch(() => null))?.ok === true);
  if (!up) throw new Error('API did not start');
}

interface Session {
  cookie: string;
  orgId: string;
  csrf: string;
  userId: string;
}

function jsonSafe(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function request(
  route: string,
  options: { method?: string; body?: unknown; session?: Session | null; cookie?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(options.headers ?? {}) };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.session) {
    headers.cookie = options.session.cookie;
    headers['x-org-id'] = options.session.orgId;
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(options.method ?? 'GET')) headers['x-csrf-token'] = options.session.csrf;
  }
  const response = await fetch(`${BASE}${route}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'manual',
  });
  const text = await response.text();
  const setCookies = response.headers.getSetCookie?.() ?? [];
  return { status: response.status, data: jsonSafe(text), text, setCookies };
}

async function register(email: string, workspace: string): Promise<Session> {
  const response = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'supersecret1', name: email.split('@')[0], workspaceName: workspace }),
  });
  const data: any = await response.json();
  if (!response.ok) throw new Error(`register failed ${response.status}: ${JSON.stringify(data)}`);
  const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  return {
    cookie,
    orgId: data.currentOrgId ?? data.workspaces?.[0]?.id,
    csrf: data.csrfToken,
    userId: data.user.id,
  };
}

function cookieFrom(setCookies: string[], name: string): string | null {
  for (const raw of setCookies) {
    const [pair] = raw.split(';');
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

async function main() {
  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', () => resolve()));
  const modelAddress = modelServer.address();
  const modelPort = typeof modelAddress === 'object' && modelAddress ? modelAddress.port : 0;
  const modelBase = `http://127.0.0.1:${modelPort}/v1`;

  try {
    log('server boot');
    await startApp();
    check('API boots with delivery migration', true);

    const alice = await register('alice@delivery.test', 'Delivery Workspace');
    check('workspace owner signed up', Boolean(alice.orgId) && Boolean(alice.csrf));

    log('agent setup');
    const provider = await request('/api/providers', {
      method: 'POST',
      session: alice,
      body: {
        name: 'Delivery mock',
        kind: 'openai_compatible',
        baseUrl: modelBase,
        apiKey: 'sk-test-delivery',
        models: [{ modelId: 'delivery-mock', displayName: 'Delivery Mock' }],
      },
    });
    check('AI provider created', provider.status === 201 && Boolean(provider.data?.id), provider.text.slice(0, 200));

    const agent = await request('/api/agents', {
      method: 'POST',
      session: alice,
      body: {
        name: 'Delivery Agent',
        description: 'Delivered to a client',
        instructions: 'You are a helpful delivery agent.',
        aiProviderId: provider.data.id,
        aiModel: 'delivery-mock',
        memoryMode: 'conversation',
      },
    });
    const agentId = agent.data?.agent?.id;
    check('agent created', agent.status === 201 && Boolean(agentId));
    await request(`/api/agents/${agentId}/status`, { method: 'POST', session: alice, body: { status: 'active' } });

    const tool = await request('/api/tools', {
      method: 'POST',
      session: alice,
      body: {
        name: 'Echo invoice',
        description: 'Echo a query to the mock API',
        key: 'echo_test',
        method: 'POST',
        url: `http://127.0.0.1:${modelPort}/echo`,
        schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        requiresApproval: true,
      },
    });
    check('approval-gated tool created', tool.status === 201 && Boolean(tool.data?.id), tool.text.slice(0, 200));
    const attached = await request(`/api/agents/${agentId}`, {
      method: 'PATCH',
      session: alice,
      body: { tools: [{ toolId: tool.data.id }] },
    });
    check('tool attached to the agent', attached.status === 200, attached.text.slice(0, 200));

    log('client and deployment');
    const client = await request('/api/delivery/clients', {
      method: 'POST',
      session: alice,
      body: { name: 'Acme Client', type: 'business', contactEmail: 'owner@acme.test' },
    });
    check('client created', client.status === 201 && Boolean(client.data?.id), client.text.slice(0, 200));
    const clientId = client.data.id;

    const deployment = await request('/api/delivery/deployments', {
      method: 'POST',
      session: alice,
      body: { clientId, agentId, name: 'Acme Personal Agent', settings: { shareConversationsAcrossChannels: false } },
    });
    check('deployment created', deployment.status === 201 && Boolean(deployment.data?.id), deployment.text.slice(0, 200));
    const deploymentId = deployment.data.id;

    const published = await request(`/api/delivery/deployments/${deploymentId}/publish`, { method: 'POST', session: alice });
    check('deployment published as version 1', published.status === 200 && published.data?.version === 1, published.text.slice(0, 200));

    const publicLinkBlocked = await request(`/api/delivery/deployments/${deploymentId}/channels`, {
      method: 'POST',
      session: alice,
      body: { channel: 'link', accessMode: 'public' },
    });
    check(
      'a public link needs an explicit publicAgent setting',
      publicLinkBlocked.status === 400,
      publicLinkBlocked.text.slice(0, 180),
    );

    const link = await request(`/api/delivery/deployments/${deploymentId}/channels`, {
      method: 'POST',
      session: alice,
      body: { channel: 'link', accessMode: 'invite', password: 'client-pass-123' },
    });
    check('private link channel created', link.status === 201 && Boolean(link.data?.publicKey), link.text.slice(0, 200));
    const linkKey = link.data.publicKey;

    log('private agent link');
    const lockedInfo = await request(`/api/public/delivery/links/${linkKey}`);
    check('link info is public and locked', lockedInfo.status === 200 && lockedInfo.data?.locked === true, lockedInfo.text.slice(0, 200));
    check('link info never shows internal ids', !JSON.stringify(lockedInfo.data).includes(deploymentId));

    const lockedChat = await request(`/api/public/delivery/links/${linkKey}/chat`, {
      method: 'POST',
      body: { message: 'hello' },
    });
    check('locked link refuses chat', lockedChat.status === 401 && lockedChat.data?.error?.code === 'link_locked', lockedChat.text.slice(0, 200));

    const wrongPassword = await request(`/api/public/delivery/links/${linkKey}/unlock`, {
      method: 'POST',
      body: { password: 'wrong' },
    });
    check('wrong password is rejected', wrongPassword.status === 401, wrongPassword.text.slice(0, 160));

    const unlock = await request(`/api/public/delivery/links/${linkKey}/unlock`, {
      method: 'POST',
      body: { password: 'client-pass-123' },
    });
    const linkCookie = cookieFrom(unlock.setCookies, 'lumo_link');
    check('correct password unlocks the link', unlock.status === 200 && Boolean(linkCookie), unlock.text.slice(0, 160));

    const firstChat = await request(`/api/public/delivery/links/${linkKey}/chat`, {
      method: 'POST',
      cookie: linkCookie!,
      body: { message: 'Hello agent, what can you do?' },
    });
    check(
      'link chat reaches the real agent runtime',
      firstChat.status === 200 && /Channel reply about/.test(firstChat.data?.reply ?? ''),
      firstChat.text.slice(0, 240),
    );
    const conversationId = firstChat.data?.conversationId;
    check('link chat returns a conversation id', Boolean(conversationId));

    const history = await request(`/api/public/delivery/links/${linkKey}/history?conversationId=${conversationId}`, { cookie: linkCookie! });
    check(
      'conversation history is stored',
      history.status === 200 && (history.data?.messages ?? []).some((message: any) => message.role === 'user'),
      JSON.stringify(history.data?.messages?.length ?? 0),
    );

    const foreignHistory = await request(`/api/public/delivery/links/${linkKey}/history?conversationId=00000000-0000-0000-0000-000000000000`, {
      cookie: linkCookie!,
    });
    check('unknown conversation ids return no messages', (foreignHistory.data?.messages ?? []).length === 0);

    const revoke = await request(`/api/public/delivery/links/${linkKey}/session`, { method: 'DELETE', cookie: linkCookie! });
    check('link session can be signed out', revoke.status === 200);
    const afterRevoke = await request(`/api/public/delivery/links/${linkKey}/chat`, {
      method: 'POST',
      cookie: linkCookie!,
      body: { message: 'hello again' },
    });
    check('revoked link session stops working', afterRevoke.status === 401, afterRevoke.text.slice(0, 160));

    log('website widget');
    const widget = await request(`/api/delivery/deployments/${deploymentId}/channels`, {
      method: 'POST',
      session: alice,
      body: { channel: 'widget', accessMode: 'public', allowedDomains: ['client-site.test'] },
    });
    check('widget channel created with an allowed domain', widget.status === 201, widget.text.slice(0, 200));
    const widgetKey = widget.data.publicKey;

    const deniedConfig = await request(`/api/public/delivery/widget/${widgetKey}/config`, {
      headers: { origin: 'https://evil-site.test' },
    });
    check('widget rejects an unlisted domain', deniedConfig.status === 403 && deniedConfig.data?.error?.code === 'widget_domain_denied', deniedConfig.text.slice(0, 200));

    const allowedConfig = await request(`/api/public/delivery/widget/${widgetKey}/config`, {
      headers: { origin: 'https://client-site.test' },
    });
    check('widget accepts the allowed domain', allowedConfig.status === 200 && allowedConfig.data?.agent?.name === 'Delivery Agent', allowedConfig.text.slice(0, 200));

    const widgetChat = await request(`/api/public/delivery/widget/${widgetKey}/chat`, {
      method: 'POST',
      headers: { origin: 'https://client-site.test' },
      body: { message: 'Hello from the website', visitorId: 'visitor-0001' },
    });
    check(
      'widget chat reaches the same agent runtime',
      widgetChat.status === 200 && /Channel reply about/.test(widgetChat.data?.reply ?? ''),
      widgetChat.text.slice(0, 240),
    );
    check('anonymous widget visitor is not verified', widgetChat.data?.verified === false);

    const widgetDeniedChat = await request(`/api/public/delivery/widget/${widgetKey}/chat`, {
      method: 'POST',
      headers: { origin: 'https://evil-site.test' },
      body: { message: 'Hello', visitorId: 'visitor-0001' },
    });
    check('widget chat rejects an unlisted domain', widgetDeniedChat.status === 403);

    log('unified runtime and tool restriction');
    const activity = await request(`/api/delivery/activity?deploymentId=${deploymentId}`, { session: alice });
    check(
      'both channels are recorded against one deployment',
      (activity.data?.activity ?? []).some((row: any) => row.channel === 'link') &&
        (activity.data?.activity ?? []).some((row: any) => row.channel === 'widget'),
      JSON.stringify((activity.data?.activity ?? []).map((row: any) => row.channel)),
    );
    const executionsAfterWidget = await request('/api/tools/executions', { session: alice });
    check(
      'anonymous widget visitor cannot run the agent tool',
      !(executionsAfterWidget.data?.executions ?? []).some((row: any) => row.tool_key === 'echo_test'),
      String((executionsAfterWidget.data?.executions ?? []).length),
    );

    log('identity mapping');
    const identity = await request(`/api/delivery/clients/${clientId}/identities`, {
      method: 'POST',
      session: alice,
      body: { displayName: 'Acme Owner', email: 'owner@acme.test' },
    });
    check('client identity created', identity.status === 201 && Boolean(identity.data?.id));
    const linked = await request(`/api/delivery/clients/${clientId}/links`, {
      method: 'POST',
      session: alice,
      body: { identityId: identity.data.id, channel: 'whatsapp', externalId: '15551234567' },
    });
    check('WhatsApp number linked to the identity', linked.status === 201 && linked.data?.verified === true, linked.text.slice(0, 200));

    const duplicate = await request(`/api/delivery/clients/${clientId}/links`, {
      method: 'POST',
      session: alice,
      body: { identityId: identity.data.id, channel: 'whatsapp', externalId: '15551234567' },
    });
    check('a channel identifier cannot be linked twice', duplicate.status === 409, duplicate.text.slice(0, 160));

    log('onboarding');
    const invite = await request(`/api/delivery/deployments/${deploymentId}/invites`, {
      method: 'POST',
      session: alice,
      body: { email: 'new-user@acme.test' },
    });
    check('invitation created', invite.status === 201 && Boolean(invite.data?.url), invite.text.slice(0, 200));
    const inviteToken = String(invite.data.url).split('/').pop()!;
    const inviteInfo = await request(`/api/public/delivery/onboarding/${inviteToken}`);
    check('invitation opens without a Lumo account', inviteInfo.status === 200 && inviteInfo.data?.usable === true, inviteInfo.text.slice(0, 200));
    const verified = await request(`/api/public/delivery/onboarding/${inviteToken}/verify`, {
      method: 'POST',
      body: { email: 'new-user@acme.test' },
    });
    check(
      'identity verification records the email and is honest without a mail provider',
      verified.status === 200 && verified.data?.emailVerificationSkipped === true,
      verified.text.slice(0, 200),
    );
    const completed = await request(`/api/public/delivery/onboarding/${inviteToken}/complete`, { method: 'POST' });
    check('setup completes and issues the agent link', completed.status === 200 && Boolean(completed.data?.channelKey), completed.text.slice(0, 200));
    const onboardCookie = cookieFrom(completed.setCookies, 'lumo_link');
    const onboardChat = await request(`/api/public/delivery/links/${completed.data.channelKey}/chat`, {
      method: 'POST',
      cookie: onboardCookie!,
      body: { message: 'I am the new client' },
    });
    check('the onboarded client can chat immediately', onboardChat.status === 200 && Boolean(onboardChat.data?.reply), onboardChat.text.slice(0, 200));

    log('approvals through the private link');
    const onboardLink = completed.data.channelKey;
    const approvalTurn = await request(`/api/public/delivery/links/${onboardLink}/chat`, {
      method: 'POST',
      cookie: onboardCookie!,
      body: { message: 'Please lookup invoice 77' },
    });
    const approveCode = /APPROVE ([a-f0-9]{8})/i.exec(approvalTurn.data?.reply ?? '')?.[1];
    check(
      'a sensitive action asks a verified client for approval',
      approvalTurn.status === 200 && approvalTurn.data?.approvalRequired === true && Boolean(approveCode),
      approvalTurn.text.slice(0, 300),
    );

    const badCode = await request(`/api/public/delivery/links/${onboardLink}/chat`, {
      method: 'POST',
      cookie: onboardCookie!,
      body: { message: 'APPROVE deadbeef' },
    });
    check('an unknown approval code is refused', /could not find a pending approval/i.test(badCode.data?.reply ?? ''), badCode.text.slice(0, 200));

    const approved = await request(`/api/public/delivery/links/${onboardLink}/chat`, {
      method: 'POST',
      cookie: onboardCookie!,
      body: { message: `APPROVE ${approveCode}` },
    });
    check('the bound approval code runs the action', approved.status === 200 && Boolean(approved.data?.reply), approved.text.slice(0, 300));
    check('the approved tool really executed', echoHits.length > 0, `echo hits=${echoHits.length}`);

    const approvals = await request(`/api/delivery/approvals`, { session: alice });
    check(
      'the approval is recorded with a decision',
      (approvals.data?.approvals ?? []).some((row: any) => row.status === 'approved'),
      JSON.stringify((approvals.data?.approvals ?? []).map((row: any) => row.status)),
    );

    log('channel security');
    const validSignature = createHmac('sha256', 'secret').update('{"a":1}').digest('hex');
    check('WhatsApp signature check accepts a real HMAC', verifyWhatsAppSignature('secret', '{"a":1}', `sha256=${validSignature}`));
    check('WhatsApp signature check rejects a bad HMAC', !verifyWhatsAppSignature('secret', '{"a":1}', 'sha256=deadbeef'));
    check('WhatsApp signature check rejects a missing header', !verifyWhatsAppSignature('secret', '{"a":1}', undefined));

    const unknownWhatsApp = await request('/api/public/delivery/whatsapp/unknown-key', {
      method: 'POST',
      body: { entry: [] },
      headers: { 'x-hub-signature-256': 'sha256=deadbeef' },
    });
    check('unknown WhatsApp webhook is a 404', unknownWhatsApp.status === 404);

    const badTelegram = await request('/api/public/delivery/telegram/unknown-key', {
      method: 'POST',
      body: { update_id: 1 },
      headers: { 'x-telegram-bot-api-secret-token': 'nope' },
    });
    check('unknown Telegram webhook is a 404', badTelegram.status === 404);

    const badTelegramConnect = await request(`/api/delivery/deployments/${deploymentId}/channels/telegram`, {
      method: 'POST',
      session: alice,
      body: { botToken: '123456789:not-a-real-token-value-000000000' },
    });
    check('a rejected Telegram token is never stored as connected', badTelegramConnect.status >= 400, badTelegramConnect.text.slice(0, 200));
    const channelsAfterTelegram = await request(`/api/delivery/deployments/${deploymentId}/channels`, { session: alice });
    check(
      'no Telegram channel exists after a failed connection',
      !(channelsAfterTelegram.data?.channels ?? []).some((row: any) => row.channel === 'telegram' && row.status === 'active'),
    );

    log('tenant isolation');
    const bob = await register('bob@delivery.test', 'Other Workspace');
    const crossRead = await request(`/api/delivery/deployments/${deploymentId}`, { session: bob });
    check('another tenant cannot read the deployment', crossRead.status === 404, String(crossRead.status));
    const crossClient = await request(`/api/delivery/clients/${clientId}`, { session: bob });
    check('another tenant cannot read the client', crossClient.status === 404, String(crossClient.status));
    const crossApprove = await request(`/api/delivery/approvals`, { session: bob });
    check('another tenant sees no approvals', (crossApprove.data?.approvals ?? []).length === 0);
    const bobDeployments = await request('/api/delivery/deployments', { session: bob });
    check('another tenant sees no deployments', (bobDeployments.data?.deployments ?? []).length === 0);

    log('suspension and revocation');
    const clientSuspend = await request(`/api/delivery/clients/${clientId}`, {
      method: 'PATCH',
      session: alice,
      body: { status: 'suspended' },
    });
    check('client can be suspended', clientSuspend.status === 200, clientSuspend.text.slice(0, 160));
    const suspendedChat = await request(`/api/public/delivery/links/${linkKey}/chat`, {
      method: 'POST',
      cookie: onboardCookie!,
      body: { message: 'Hello?' },
    });
    check('a suspended client cannot use the link', suspendedChat.status === 404, suspendedChat.text.slice(0, 160));
    await request(`/api/delivery/clients/${clientId}`, { method: 'PATCH', session: alice, body: { status: 'active' } });

    const pause = await request(`/api/delivery/deployments/${deploymentId}/status`, {
      method: 'POST',
      session: alice,
      body: { status: 'paused' },
    });
    check('deployment can be paused', pause.status === 200);
    const pausedChat = await request(`/api/public/delivery/links/${linkKey}/unlock`, {
      method: 'POST',
      body: { password: 'client-pass-123' },
    });
    check('a paused deployment stops new access', pausedChat.status === 404, pausedChat.text.slice(0, 160));
    await request(`/api/delivery/deployments/${deploymentId}/status`, { method: 'POST', session: alice, body: { status: 'active' } });

    const detail = await request(`/api/delivery/deployments/${deploymentId}`, { session: alice });
    const versionOne = (detail.data?.versions ?? []).find((version: any) => version.version === 1);
    check('publish history is available for rollback', Boolean(versionOne), detail.text.slice(0, 200));
    if (!versionOne) throw new Error('No version 1 to roll back to');
    const rollback = await request(`/api/delivery/deployments/${deploymentId}/rollback`, {
      method: 'POST',
      session: alice,
      body: { versionId: versionOne.id },
    });
    check('rollback restores the published version', rollback.status === 200 && rollback.data?.version === 1, rollback.text.slice(0, 160));

    const usage = await request('/api/delivery/stats', { session: alice });
    check(
      'delivery usage is metered per message',
      usage.status === 200 && Number(usage.data?.messages_7d) > 0,
      JSON.stringify(usage.data),
    );
  } finally {
    proc?.kill('SIGTERM');
    modelServer.close();
  }

  console.log(`\nDelivery tests: ${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('Failures:');
    for (const failure of failures) console.log(`  - ${failure}`);
  }
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  proc?.kill('SIGTERM');
  modelServer.close();
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
});
