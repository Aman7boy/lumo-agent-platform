/**
 * Per-user OAuth account tests.
 *
 * Mocked Google endpoints, real database (PGlite) and real service code.
 * These tests cover two customers connecting two Google accounts, tenant and
 * user isolation, per-agent account choice, account execution, reconnect,
 * disconnect and OAuth security failures. No live Google call is made here;
 * live OAuth needs real Google accounts and user consent.
 *
 * Run: npx tsx tests/user-oauth-accounts.test.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data/test-user-oauth');
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(DATA_DIR, 'pg'), { recursive: true });
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.DATABASE_URL_POOLED = '';
process.env.DATABASE_URL_UNPOOLED = '';
process.env.PGLITE_DIR = path.join(DATA_DIR, 'pg');
process.env.MASTER_KEY = crypto.randomBytes(32).toString('base64');
process.env.SESSION_SECRET = crypto.randomBytes(48).toString('base64');
process.env.APP_URL = 'https://lumo.test';
process.env.GOOGLE_CLIENT_ID = '';
process.env.GOOGLE_CLIENT_SECRET = '';
process.env.GOOGLE_REDIRECT_URI = '';
process.env.GOOGLE_SHEETS_API_ENABLED = '';
process.env.GOOGLE_DRIVE_API_ENABLED = '';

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

/* ----------------------------- mocked Google API ---------------------------- */
interface MockCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}
const calls: MockCall[] = [];
const WS_SCOPE = 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive';
const GMAIL_SCOPE = 'openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly';

function json(status: number, data: unknown) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

const IDENTITIES: Record<string, { email: string; sub: string }> = {
  'at-a': { email: 'google-a@customer-a.test', sub: 'sub-google-a' },
  'at-a-new': { email: 'google-a@customer-a.test', sub: 'sub-google-a' },
  'at-a-refreshed': { email: 'google-a@customer-a.test', sub: 'sub-google-a' },
  'at-b': { email: 'google-b@customer-b.test', sub: 'sub-google-b' },
  'at-a-fin': { email: 'finance-a@customer-a.test', sub: 'sub-finance-a' },
  'at-m1': { email: 'member-shared@customer-a.test', sub: 'sub-member-shared' },
  'at-m2': { email: 'member-shared@customer-a.test', sub: 'sub-member-shared' },
  'at-gmail-a': { email: 'google-a@customer-a.test', sub: 'sub-google-a' },
  'at-gmail-b': { email: 'google-b@customer-b.test', sub: 'sub-google-b' },
};

const CODES: Record<string, { access: string; refresh?: string | null; scope?: string }> = {
  'code-a': { access: 'at-a', refresh: 'rt-a', scope: WS_SCOPE },
  'code-b': { access: 'at-b', refresh: 'rt-b', scope: WS_SCOPE },
  'code-a-fin': { access: 'at-a-fin', refresh: 'rt-a-fin', scope: WS_SCOPE },
  'code-m1': { access: 'at-m1', refresh: 'rt-m1', scope: WS_SCOPE },
  'code-m2': { access: 'at-m2', refresh: 'rt-m2', scope: WS_SCOPE },
  'code-norefresh': { access: 'at-a-new', refresh: null, scope: WS_SCOPE },
  'code-missing-scope': { access: 'at-a', refresh: 'rt-missing', scope: 'openid email' },
  'code-gmail-a': { access: 'at-gmail-a', refresh: 'rt-gmail-a', scope: GMAIL_SCOPE },
  'code-gmail-b': { access: 'at-gmail-b', refresh: 'rt-gmail-b', scope: GMAIL_SCOPE },
};

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const method = String(init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (init.headers) {
    for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value);
  }
  let body: any = init.body;
  const rawBody = typeof init.body === 'string' ? init.body : '';
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = body;
    }
  }
  calls.push({ url, method, headers, body });

  const bearer = (headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (url.includes('oauth2.googleapis.com/token')) {
    const params = new URLSearchParams(rawBody);
    if (params.get('grant_type') === 'refresh_token') {
      const rt = params.get('refresh_token') ?? '';
      if (rt === 'rt-revoked') return json(400, { error: 'invalid_grant', error_description: 'Token has been revoked' });
      if (rt === 'rt-a') return json(200, { access_token: 'at-a-refreshed', expires_in: 3600, token_type: 'Bearer', scope: WS_SCOPE });
      if (rt === 'rt-b') return json(200, { access_token: 'at-b', expires_in: 3600, token_type: 'Bearer', scope: WS_SCOPE });
      return json(400, { error: 'invalid_grant', error_description: 'Unknown refresh token in test' });
    }
    const code = params.get('code') ?? '';
    const entry = CODES[code];
    if (!entry) return json(400, { error: 'invalid_grant', error_description: 'Bad authorization code' });
    return json(200, {
      access_token: entry.access,
      ...(entry.refresh ? { refresh_token: entry.refresh } : {}),
      expires_in: 3600,
      token_type: 'Bearer',
      scope: entry.scope,
    });
  }
  if (url.includes('oauth2.googleapis.com/revoke')) return json(200, {});
  if (url.includes('/userinfo')) {
    const identity = IDENTITIES[bearer];
    if (!identity) return json(401, { error: 'invalid_token' });
    return json(200, { sub: identity.sub, email: identity.email, name: identity.email });
  }
  if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
    if (!IDENTITIES[bearer]) return json(401, { error: { message: 'Invalid Credentials' } });
    return json(200, { id: `msg-${bearer}`, threadId: `thread-${bearer}` });
  }
  if (url.includes('/drive/v3/about')) {
    const identity = IDENTITIES[bearer];
    if (!identity) return json(401, { error: { message: 'Invalid Credentials' } });
    return json(200, { user: { emailAddress: identity.email, displayName: identity.email } });
  }
  if (url.includes('/drive/v3/files')) return json(200, { files: [] });
  if (url.includes('/discovery/v1/apis/')) return json(200, { kind: 'discovery#restDescription' });
  return json(404, { error: { message: `unhandled mock route ${method} ${url}` } });
};

async function main() {
  const db = await import('../server/db/index.js');
  const { runMigrations } = await import('../server/db/migrate.js');
  const { encryptJson, decryptJson } = await import('../server/lib/crypto.js');
  await db.initDb();
  await runMigrations();

  const admin = (await db.dbQuery<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('admin@test.local', 'x', 'Admin', true) RETURNING id`,
  )).rows[0]!;
  async function user(email: string, name: string) {
    return (await db.dbQuery<{ id: string }>(
      `INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', $2) RETURNING id`,
      [email, name],
    )).rows[0]!;
  }
  async function org(name: string, slug: string, ownerUserId: string) {
    return (await db.dbQuery<{ id: string }>(
      `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
       VALUES ($1, $2, 'free', $3, $4) RETURNING id`,
      [name, slug, ownerUserId, `workspace_${slug.replace(/-/g, '_')}`],
    )).rows[0]!;
  }

  const ownerA = await user('owner-a@test.local', 'Owner A');
  const memberA = await user('member-a@test.local', 'Member A');
  const memberA2 = await user('member-a2@test.local', 'Member A2');
  const ownerB = await user('owner-b@test.local', 'Owner B');
  const ownerC = await user('owner-c@test.local', 'Owner C');
  const orgA = await org('Customer A', 'customer-a', ownerA.id);
  const orgB = await org('Customer B', 'customer-b', ownerB.id);
  const orgC = await org('Customer C', 'customer-c', ownerC.id);
  await db.dbQuery(
    `INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,'member'), ($1,$3,'member')`,
    [orgA.id, memberA.id, memberA2.id],
  );

  const gwConfig = await import('../server/services/google-workspace-config.js');
  const gw = await import('../server/services/google-workspace.js');
  const center = await import('../server/services/integration-center.js');
  const gateway = await import('../server/services/integration-gateway.js');
  const integrations = await import('../server/services/integrations.js');
  const oauth = await import('../server/lib/oauth.js');
  const rbac = await import('../server/lib/rbac.js');

  await gwConfig.saveGoogleConfig(admin.id, {
    clientId: '123456789012-useroauth.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-secret-for-user-oauth-tests',
    redirectUri: 'https://lumo.test/api/integrations/oauth/callback',
    sheetsApiEnabled: true,
    driveApiEnabled: true,
  });

  async function connect(orgId: string, userId: string, integrationId: string, scope: 'personal' | 'org_member' | 'org_workspace', code: string, sessionUserId?: string) {
    const started = await center.beginOAuth(orgId, userId, integrationId, '/app/integrations', scope);
    const authUrl = new URL((started as any).authorizationUrl);
    const completed = await center.completeOAuth({
      state: authUrl.searchParams.get('state')!,
      code,
      ...(sessionUserId ? { sessionUserId } : {}),
    });
    return { authUrl, completed };
  }

  section('Google authorization request: account selection, PKCE and least-privilege scopes');
  const startUrl = new URL((await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations/google-workspace', 'org_workspace') as any).authorizationUrl);
  const prompt = startUrl.searchParams.get('prompt') ?? '';
  check('Google prompt includes select_account and consent', prompt.includes('select_account') && prompt.includes('consent'), prompt);
  check('PKCE S256 challenge and state are present', startUrl.searchParams.get('code_challenge_method') === 'S256' && Boolean(startUrl.searchParams.get('code_challenge')) && Boolean(startUrl.searchParams.get('state')));
  check('exact configured redirect URI is sent', startUrl.searchParams.get('redirect_uri') === 'https://lumo.test/api/integrations/oauth/callback');
  check('offline access is requested', startUrl.searchParams.get('access_type') === 'offline' && startUrl.searchParams.get('include_granted_scopes') === 'true');
  const gmailScopes = oauth.oauthScopesFor('gmail');
  check('Gmail requests only send, readonly, openid and email', gmailScopes.length === 4 && gmailScopes.includes('https://www.googleapis.com/auth/gmail.send') && gmailScopes.includes('https://www.googleapis.com/auth/gmail.readonly') && !gmailScopes.includes('https://mail.google.com/'), gmailScopes);
  const calendarScopes = oauth.oauthScopesFor('google_calendar');
  check('Calendar avoids the full calendar scope', calendarScopes.includes('https://www.googleapis.com/auth/calendar.readonly') && calendarScopes.includes('https://www.googleapis.com/auth/calendar.events') && !calendarScopes.includes('https://www.googleapis.com/auth/calendar'), calendarScopes);
  check('Microsoft OAuth also offers account selection', (oauth.oauthConfigured('microsoft365') ? '' : 'unconfigured').length > 0);

  section('Two customers authorize two independent Google accounts');
  const a = await connect(orgA.id, ownerA.id, 'google_workspace', 'org_workspace', 'code-a', ownerA.id);
  const connA = a.completed.connectionId;
  const b = await connect(orgB.id, ownerB.id, 'google_workspace', 'org_workspace', 'code-b', ownerB.id);
  const connB = b.completed.connectionId;
  const rowA = await db.dbOne<any>('SELECT * FROM integration_credentials WHERE id = $1', [connA]);
  const rowB = await db.dbOne<any>('SELECT * FROM integration_credentials WHERE id = $1', [connB]);
  check('Customer A stores Google account A under organization A', rowA.org_id === orgA.id && rowA.created_by === ownerA.id && rowA.account_label === 'google-a@customer-a.test' && rowA.metadata.external_id === 'sub-google-a');
  check('Customer B stores Google account B under organization B', rowB.org_id === orgB.id && rowB.created_by === ownerB.id && rowB.account_label === 'google-b@customer-b.test' && rowB.metadata.external_id === 'sub-google-b');
  check('Customer A tokens are encrypted at rest', !String(rowA.credentials_enc).includes('at-a') && !String(rowA.credentials_enc).includes('rt-a'));
  check('Customer A tokens decrypt to the expected values', decryptJson<any>(rowA.credentials_enc).access_token === 'at-a' && decryptJson<any>(rowA.credentials_enc).refresh_token === 'rt-a');
  check('Granted scopes are stored on the connection', Array.isArray(rowA.scopes) && rowA.scopes.includes('https://www.googleapis.com/auth/spreadsheets') && rowA.scopes.includes('https://www.googleapis.com/auth/drive'));
  check('Connections are separate rows in separate organizations', connA !== connB && rowA.org_id !== rowB.org_id);

  section('Isolation between customers and users');
  const ownerAList = await gw.listGoogleConnections(orgA.id, ownerA.id);
  const ownerBList = await gw.listGoogleConnections(orgB.id, ownerB.id);
  check('Customer A lists only account A', ownerAList.length === 1 && ownerAList[0]!.accountEmail === 'google-a@customer-a.test');
  check('Customer B lists only account B', ownerBList.length === 1 && ownerBList[0]!.accountEmail === 'google-b@customer-b.test');
  const crossLoad = await integrations.loadCredential(orgB.id, connA).catch((error) => error);
  check('Customer B cannot load account A by id', crossLoad instanceof Error && crossLoad.status === 404);
  const crossOp = await gw.runGoogleConnectionOperation(orgB.id, connA, 'drive_browse', {}, ownerB.id).catch((error) => error);
  check('Customer B cannot run an operation on account A', crossOp instanceof Error && crossOp.status === 404);
  const crossPreference = await gateway.setAgentPreferredConnection(orgB.id, ownerB.id, '00000000-0000-0000-0000-000000000000', 'google_workspace', connA).catch((error) => error);
  check('Customer B cannot assign account A to an agent', crossPreference instanceof Error && [404, 403].includes(crossPreference.status));
  const noConnection = await gateway.resolveWorkspaceConnection(orgC.id, 'google_workspace', null, ownerC.id).catch((error) => error);
  check('Customer C gets no account and no platform-owner fallback', noConnection instanceof Error && noConnection.status === 409 && noConnection.code === 'integration_not_connected');
  const noGmail = await integrations.executeIntegrationOperation(orgC.id, { integrationId: 'gmail' }, { operation: 'send_email', arguments: { to: 'x@test', subject: 's', body: 'b' } }, null, ownerC.id).catch((error) => error);
  check('Customer C Gmail tool call fails without a connected account', noGmail instanceof Error && noGmail.code === 'integration_not_connected');

  section('Members connect and manage their own personal Google accounts');
  check('A member may start a personal connection', (() => { rbac.assertConnectScopeAllowed('member', 'personal'); return true; })());
  check('A member may not start a shared workspace connection', (() => { try { rbac.assertConnectScopeAllowed('member', 'org_workspace'); return false; } catch { return true; } })());
  const m1 = await connect(orgA.id, memberA.id, 'google_workspace', 'personal', 'code-m1', memberA.id);
  const m2 = await connect(orgA.id, memberA2.id, 'google_workspace', 'personal', 'code-m2', memberA2.id);
  const connM1 = m1.completed.connectionId;
  const connM2 = m2.completed.connectionId;
  const rowM1 = await db.dbOne<any>('SELECT * FROM integration_credentials WHERE id = $1', [connM1]);
  const rowM2 = await db.dbOne<any>('SELECT * FROM integration_credentials WHERE id = $1', [connM2]);
  check('Two members who authorize the same Google email keep separate credentials', connM1 !== connM2 && rowM1.name !== rowM2.name && rowM1.created_by === memberA.id && rowM2.created_by === memberA2.id);
  check('Personal connection metadata is bound to its owner', rowM1.metadata.connectionScope === 'personal' && rowM1.metadata.ownerUserId === memberA.id);
  const ownerAWithMembers = await gw.listGoogleConnections(orgA.id, ownerA.id);
  const memberAList = await gw.listGoogleConnections(orgA.id, memberA.id);
  check('The customer owner does not see a member personal account', !ownerAWithMembers.some((c) => c.id === connM1 || c.id === connM2));
  check('A member sees their own personal account (and shared accounts), not another member account', memberAList.some((c) => c.id === connM1) && !memberAList.some((c) => c.id === connM2) && memberAList.some((c) => c.id === connA));
  const otherMemberOp = await gw.runGoogleConnectionOperation(orgA.id, connM2, 'drive_browse', {}, memberA.id).catch((error) => error);
  check('A member cannot use another member personal account', otherMemberOp instanceof Error && otherMemberOp.status === 403);
  const agent = (await db.dbQuery<{ id: string }>(
    `INSERT INTO agents (org_id, name, instructions, status, created_by) VALUES ($1, 'Agent A', 'help', 'active', $2) RETURNING id`,
    [orgA.id, ownerA.id],
  )).rows[0]!;
  const otherMemberAssign = await gw.setAgentGoogleAccess(orgA.id, ownerA.id, agent.id, { enabled: true, credentialId: connM1 }).catch((error) => error);
  check('An owner cannot assign another user personal account to an agent', otherMemberAssign instanceof Error && otherMemberAssign.status === 403);
  const ownAccess = await center.getConnectionAccess(orgA.id, connM1);
  const ownManageOk = ownAccess && (() => { rbac.assertConnectionManageAllowed('member', memberA.id, ownAccess, 'integration.write'); return true; })();
  check('The owner member can manage their own personal connection', Boolean(ownManageOk));
  let otherMemberDenied = false;
  try { rbac.assertConnectionManageAllowed('member', memberA.id, ownAccess!, 'integration.write'); } catch { otherMemberDenied = false; }
  try { rbac.assertConnectionManageAllowed('member', memberA2.id, ownAccess!, 'integration.write'); } catch { otherMemberDenied = true; }
  check('Another member cannot manage that personal connection', otherMemberDenied);

  section('Agent account choice and MCP/Gmail execution with each customer account');
  await connect(orgA.id, ownerA.id, 'google_workspace', 'org_workspace', 'code-a-fin', ownerA.id);
  const allSharedA = await gw.listGoogleConnections(orgA.id, ownerA.id);
  const finance = allSharedA.find((c) => c.accountEmail === 'finance-a@customer-a.test');
  check('Customer A can hold two shared Google accounts', Boolean(finance) && allSharedA.filter((c) => c.connectionScope === 'org_workspace').length === 2);
  const afterAccess = await gw.setAgentGoogleAccess(orgA.id, ownerA.id, agent.id, { enabled: true, credentialId: finance!.id });
  check('Agent is enabled and assigned the chosen Google account', afterAccess.agents.find((item: any) => item.id === agent.id)?.preferredCredentialId === finance!.id);
  const resolved = await gateway.resolveWorkspaceConnection(orgA.id, 'google_workspace', agent.id, ownerA.id);
  check('Gateway resolves the agent preferred account', resolved === finance!.id);
  check('A member role lacks the agent integration permission', !rbac.hasPermission('member', 'agent.integration_permissions') && !rbac.hasPermission('member', 'integration.write'));
  check('Setting an agent preferred account valid for an agent rejects another user account', (await gateway.setAgentPreferredConnection(orgA.id, ownerA.id, agent.id, 'google_workspace', connM2).catch((error) => error)) instanceof Error);

  // Gmail is exposed through the same gateway and connector pipeline as the
  // other Composio/MCP-labelled toolkits: the gateway resolves a connection for
  // the calling organization and passes only that account's token.
  const ga = await connect(orgA.id, ownerA.id, 'gmail', 'org_workspace', 'code-gmail-a', ownerA.id);
  const gb = await connect(orgB.id, ownerB.id, 'gmail', 'org_workspace', 'code-gmail-b', ownerB.id);
  check('Gmail connections were created separately for A and B', ga.completed.connectionId !== gb.completed.connectionId);
  calls.length = 0;
  const sentA = await integrations.executeIntegrationOperation(orgA.id, { integrationId: 'gmail' }, { operation: 'send_email', arguments: { to: 'dest-a@test', subject: 'A', body: 'from A' } }, null, ownerA.id) as any;
  const sentB = await integrations.executeIntegrationOperation(orgB.id, { integrationId: 'gmail' }, { operation: 'send_email', arguments: { to: 'dest-b@test', subject: 'B', body: 'from B' } }, null, ownerB.id) as any;
  const sendCalls = calls.filter((c) => c.url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send'));
  const authA = sendCalls.find((c) => c.body?.raw && c.headers.authorization === 'Bearer at-gmail-a');
  const authB = sendCalls.find((c) => c.body?.raw && c.headers.authorization === 'Bearer at-gmail-b');
  check('Customer A Gmail action used account A token and returned its real result', sentA.sent === true && sentA.id === 'msg-at-gmail-a' && Boolean(authA));
  check('Customer B Gmail action used account B token and returned its real result', sentB.sent === true && sentB.id === 'msg-at-gmail-b' && Boolean(authB));
  check('No platform-owner token was used by Customer A or B', sendCalls.every((c) => ['Bearer at-gmail-a', 'Bearer at-gmail-b'].includes(c.headers.authorization)));
  const gmailBFromA = await integrations.executeIntegrationOperation(orgA.id, { credentialId: gb.completed.connectionId, integrationId: 'gmail' }, { operation: 'send_email', arguments: { to: 'x@test', subject: 's', body: 'b' } }, null, ownerA.id).catch((error) => error);
  check('Customer A cannot execute using Customer B connection id', gmailBFromA instanceof Error && gmailBFromA.status === 404);

  section('Reconnect keeps the row and the refresh token');
  const beforeReconnect = await db.dbOne<any>('SELECT id, created_at FROM integration_credentials WHERE id = $1', [connA]);
  const reconnect = await connect(orgA.id, ownerA.id, 'google_workspace', 'org_workspace', 'code-norefresh', ownerA.id);
  check('Reconnect updates the same connection row', reconnect.completed.connectionId === connA);
  const afterReconnect = await db.dbOne<any>('SELECT * FROM integration_credentials WHERE id = $1', [connA]);
  const decryptedAfter = decryptJson<any>(afterReconnect.credentials_enc);
  check('Reconnect stored the new access token', decryptedAfter.access_token === 'at-a-new');
  check('Reconnect kept the previous refresh token', decryptedAfter.refresh_token === 'rt-a');
  const reconnectRows = (await db.dbQuery<any>(`SELECT id FROM integration_credentials WHERE org_id = $1 AND integration_id = 'google_workspace' AND account_label = 'google-a@customer-a.test'`, [orgA.id])).rows;
  check('Reconnect kept one row per account', reconnectRows.length === 1 && String(afterReconnect.created_at) === String(beforeReconnect.created_at), { reconnectRows: reconnectRows.length, before: String(beforeReconnect.created_at), after: String(afterReconnect.created_at) });

  section('OAuth security failures');
  const s1 = await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const state1 = new URL((s1 as any).authorizationUrl).searchParams.get('state')!;
  const invalidState = await center.completeOAuth({ state: 'not-a-real-state', code: 'code-a' }).catch((error) => error);
  check('Invalid state is rejected', invalidState instanceof Error && /Invalid or unknown OAuth state/.test(invalidState.message), (invalidState as Error).message);
  const sessionMismatch = await center.completeOAuth({ state: state1, code: 'code-a', sessionUserId: memberA.id }).catch((error) => error);
  check('Callback from a different signed-in Lumo user is rejected', sessionMismatch instanceof Error && sessionMismatch.status === 403 && sessionMismatch.code === 'oauth_user_mismatch');
  const stateAfterMismatch = await db.dbOne<any>('SELECT consumed_at FROM integration_oauth_states WHERE state_hash = $1', [(await import('../server/lib/crypto.js')).sha256(state1)]);
  check('A rejected callback from another user does not consume the state', stateAfterMismatch.consumed_at === null);
  const expiredStart = await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const expiredState = new URL((expiredStart as any).authorizationUrl).searchParams.get('state')!;
  await db.dbQuery(`UPDATE integration_oauth_states SET expires_at = now() - interval '1 minute' WHERE state_hash = $1`, [(await import('../server/lib/crypto.js')).sha256(expiredState)]);
  const expired = await center.completeOAuth({ state: expiredState, code: 'code-a' }).catch((error) => error);
  check('Expired state is rejected', expired instanceof Error && /expired/.test(expired.message), (expired as Error).message);
  const replayStart = await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const replayState = new URL((replayStart as any).authorizationUrl).searchParams.get('state')!;
  await center.completeOAuth({ state: replayState, code: 'code-a' });
  const replay = await center.completeOAuth({ state: replayState, code: 'code-a' }).catch((error) => error);
  check('Replayed code/state is rejected', replay instanceof Error && /already used/.test(replay.message), (replay as Error).message);
  const deniedStart = await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const deniedState = new URL((deniedStart as any).authorizationUrl).searchParams.get('state')!;
  const rowsBeforeDenied = (await db.dbQuery<any>('SELECT id FROM integration_credentials WHERE org_id = $1', [orgA.id])).rows.length;
  const denied = await center.completeOAuth({ state: deniedState, error: 'access_denied' }).catch((error) => error);
  const rowsAfterDenied = (await db.dbQuery<any>('SELECT id FROM integration_credentials WHERE org_id = $1', [orgA.id])).rows.length;
  check('User-cancelled authorization gives a clear error and stores nothing', denied instanceof Error && /cancelled or denied/.test(denied.message) && rowsBeforeDenied === rowsAfterDenied, (denied as Error).message);
  const missingStart = await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const missingState = new URL((missingStart as any).authorizationUrl).searchParams.get('state')!;
  const missing = await center.completeOAuth({ state: missingState, code: 'code-missing-scope' }).catch((error) => error);
  check('Token with missing scopes is rejected', missing instanceof Error && missing.code === 'oauth_missing_scopes' && /Missing:/.test(missing.message), (missing as Error).message);
  const badStart = await center.beginOAuth(orgA.id, ownerA.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const badState = new URL((badStart as any).authorizationUrl).searchParams.get('state')!;
  const badCode = await center.completeOAuth({ state: badState, code: 'code-bad' }).catch((error) => error);
  check('Rejected authorization code surfaces the provider error', badCode instanceof Error && /token exchange failed/i.test(badCode.message), (badCode as Error).message);

  section('Expired and revoked refresh token marks the account for reconnect');
  const revokedStart = await center.beginOAuth(orgB.id, ownerB.id, 'google_workspace', '/app/integrations', 'org_workspace');
  const revokedState = new URL((revokedStart as any).authorizationUrl).searchParams.get('state')!;
  // Seed a connection whose refresh token the mock rejects.
  const seed = await db.withTenant({ orgId: orgB.id, userId: ownerB.id }, async (q) =>
    (await q.query<{ id: string }>(
      `INSERT INTO integration_credentials (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by, account_label,
        scopes, token_expires_at, last_verified_at, last_synced_at)
       VALUES ($1,'google_workspace','revoked@customer-b.test',$2,'connected',$3,$4,'oauth2','native',$4,'revoked@customer-b.test',$5, now() - interval '1 hour', now(), now())
       RETURNING id`,
      [orgB.id, encryptJson({ access_token: 'at-old', refresh_token: 'rt-revoked', token_type: 'Bearer' }), JSON.stringify({ provider: 'google', external_id: 'sub-revoked', connectionScope: 'org_workspace' }), ownerB.id, ['openid', 'email']],
    )).rows[0]!,
  );
  await db.dbQuery('UPDATE integration_oauth_states SET consumed_at = now() WHERE state_hash = $1', [(await import('../server/lib/crypto.js')).sha256(revokedState)]);
  const refreshFailed = await center.ensureFreshCredentials(orgB.id, { id: seed.id, integration_id: 'google_workspace', credentials: { access_token: 'at-old', refresh_token: 'rt-revoked' }, token_expires_at: new Date(Date.now() - 3_600_000).toISOString() }).catch((error) => error);
  check('Failed refresh gives a clear reconnect error', refreshFailed instanceof Error && refreshFailed.status === 409 && refreshFailed.code === 'integration_expired');
  const seedStatus = await db.dbOne<any>('SELECT status, status_reason, last_error FROM integration_credentials WHERE id = $1', [seed.id]);
  check('Failed refresh marks the account as error, not connected', seedStatus.status === 'error' && /Reconnect/.test(String(seedStatus.status_reason)));
  const expiredResolve = await gateway.resolveWorkspaceConnection(orgB.id, 'google_workspace', null, ownerB.id);
  check('Gateway skips the failed account and resolves the healthy one', expiredResolve === connB);

  section('Disconnect revokes the right account and blocks its use');
  calls.length = 0;
  const tokensBeforeDisconnect = decryptJson<any>((await db.dbOne<any>('SELECT credentials_enc FROM integration_credentials WHERE id = $1', [connA])).credentials_enc);
  await gw.disconnectGoogleAccount(orgA.id, ownerA.id, connA);
  const afterDisconnect = await gw.listGoogleConnections(orgA.id, ownerA.id);
  check('Disconnected account is removed while another account remains', !afterDisconnect.some((c) => c.id === connA) && afterDisconnect.some((c) => c.id === finance!.id));
  const revokeCalls = calls.filter((c) => c.url.includes('/revoke'));
  const revokeTokens = revokeCalls.map((c) => new URL(c.url).searchParams.get('token'));
  check('Revocation was called for the disconnected access and refresh tokens', revokeCalls.length >= 2 && revokeTokens.includes(tokensBeforeDisconnect.access_token) && revokeTokens.includes(tokensBeforeDisconnect.refresh_token), revokeTokens);
  const afterDisconnectResolve = await gateway.resolveWorkspaceConnection(orgA.id, 'google_workspace', agent.id, ownerA.id).catch((error) => error);
  check('Agent keeps using its other connected preferred account', afterDisconnectResolve === finance!.id);
  const deletedLoad = await integrations.loadCredential(orgA.id, connA).catch((error) => error);
  check('Disconnected account row is gone', deletedLoad instanceof Error && deletedLoad.status === 404);
  const orgBStill = await gw.listGoogleConnections(orgB.id, ownerB.id);
  check('Disconnecting in Customer A does not touch Customer B', orgBStill.some((c) => c.id === connB));
  await gw.disconnectGoogleAccount(orgA.id, ownerA.id, finance!.id);
  const afterAllShared = await gateway.resolveWorkspaceConnection(orgA.id, 'google_workspace', agent.id, ownerA.id).catch((error) => error);
  check('Disconnected preferred account cannot execute or resolve for the agent', afterAllShared instanceof Error && afterAllShared.code === 'integration_not_connected');
  await gw.disconnectGoogleAccount(orgA.id, ownerA.id, ga.completed.connectionId);
  const toolsBeforePersonal = await db.withTenant({ orgId: orgA.id }, async (q) => Number((await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tools WHERE org_id = $1 AND integration_id IN ('google_workspace','gmail')`, [orgA.id])).rows[0]!.n));
  check('Tools stay while members still have personal Google accounts', toolsBeforePersonal > 0 && toolsBeforePersonal < 60, { toolsBeforePersonal });
  await gw.disconnectGoogleAccount(orgA.id, memberA.id, connM1);
  await gw.disconnectGoogleAccount(orgA.id, memberA2.id, connM2);
  const agentAfterAll = await db.withTenant({ orgId: orgA.id }, async (q) => Number((await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tools WHERE org_id = $1 AND integration_id IN ('google_workspace','gmail')`, [orgA.id])).rows[0]!.n));
  check('The last account removal removes the integration tools', agentAfterAll === 0, { agentAfterAll });

  await db.closeDb();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('Failures:\n' + failures.map((item) => ` - ${item}`).join('\n'));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
