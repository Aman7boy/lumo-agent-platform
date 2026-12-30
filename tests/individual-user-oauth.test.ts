/**
 * Individual user OAuth lifecycle tests (service level, mocked Composio).
 *
 * Real service and RBAC code against an isolated PGlite database and a local
 * mock Composio v3.1 HTTP server. No external network call is made.
 *
 * Run: npx tsx tests/individual-user-oauth.test.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const DATA_DIR = path.resolve('data/test-individual-user-oauth');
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
process.env.COMPOSIO_API_KEY = '';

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

/* ------------------------------ mock Composio ------------------------------ */

const MOCK_KEY = 'mock-composio-key';
const mockAccounts = new Map<
  string,
  { userId: string; authConfigId: string; toolkit: string; email: string; status: string; statusReason: string | null }
>();
let lastLinkUserId: string | undefined;
let lastLinkCallbackUrl: string | undefined;
let linkCounter = 0;
let deleteCalls = 0;

const mock = http.createServer((req, res) => {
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
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.headers['x-api-key'] !== MOCK_KEY) {
      json(401, { error: { message: 'Invalid API key', slug: 'APIKey_Invalid' } });
      return;
    }
    if (url.pathname.endsWith('/toolkits') && req.method === 'GET') {
      json(200, {
        items: [
          {
            slug: 'gmail',
            name: 'Gmail',
            auth_schemes: [{ scheme: 'OAUTH2' }],
            meta: { name: 'Gmail', description: 'Email', tools_count: 2, categories: [{ name: 'Communication' }] },
          },
        ],
        next_cursor: null,
      });
      return;
    }
    if (url.pathname.includes('/toolkits/gmail') && req.method === 'GET') {
      json(200, {
        slug: 'gmail',
        meta: { name: 'Gmail' },
        composio_managed_auth_schemes: ['OAUTH2'],
        auth_config_details: [{ mode: 'OAUTH2', fields: { auth_config_creation: { required: [] }, connected_account_initiation: { required: [] } } }],
      });
      return;
    }
    if (url.pathname.endsWith('/auth_configs') && req.method === 'GET') {
      json(200, {
        items: [
          { id: 'ac_gmail', auth_scheme: 'OAUTH2', is_composio_managed: true, status: 'ENABLED', toolkit: { slug: 'gmail' } },
        ],
        next_cursor: null,
      });
      return;
    }
    if (url.pathname.endsWith('/connected_accounts/link') && req.method === 'POST') {
      linkCounter += 1;
      const connectedAccountId = `ca_mock_gmail_${linkCounter}`;
      lastLinkUserId = body?.user_id;
      lastLinkCallbackUrl = body?.callback_url;
      mockAccounts.set(connectedAccountId, {
        userId: String(body?.user_id ?? ''),
        authConfigId: String(body?.auth_config_id ?? ''),
        toolkit: 'gmail',
        email: `user-${linkCounter}@example.test`,
        status: 'ACTIVE',
        statusReason: null,
      });
      json(200, { redirect_url: `https://connect.composio.test/${connectedAccountId}`, connected_account_id: connectedAccountId, expires_at: null });
      return;
    }
    if (url.pathname.endsWith('/connected_accounts') && req.method === 'GET') {
      const filter = url.searchParams.get('user_ids');
      const items = [...mockAccounts.entries()]
        .filter(([, account]) => !filter || account.userId === filter)
        .map(([id, account]) => ({
          id,
          status: account.status,
          status_reason: account.statusReason,
          toolkit: { slug: account.toolkit },
          auth_config_id: account.authConfigId,
          alias: null,
          account_identity: { email: account.email },
        }));
      json(200, { items, next_cursor: null });
      return;
    }
    if (url.pathname.includes('/connected_accounts/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.split('/connected_accounts/')[1] ?? '');
      const account = mockAccounts.get(id);
      if (!account) {
        json(404, { error: { message: 'Connected account not found' } });
        return;
      }
      json(200, {
        id,
        status: account.status,
        status_reason: account.statusReason,
        toolkit: { slug: account.toolkit },
        auth_config_id: account.authConfigId,
        alias: null,
        account_identity: { email: account.email },
      });
      return;
    }
    if (url.pathname.includes('/connected_accounts/') && req.method === 'DELETE') {
      deleteCalls += 1;
      json(200, {});
      return;
    }
    if (url.pathname.includes('/connected_accounts/') && req.method === 'POST' && url.pathname.endsWith('/revoke')) {
      deleteCalls += 1;
      json(200, {});
      return;
    }
    if (url.pathname.includes('/tools/execute/')) {
      json(200, { successful: true, data: { ok: true } });
      return;
    }
    json(404, { error: { message: 'Not found' } });
  });
});

function stateOf(callbackUrl: string | undefined): string {
  if (!callbackUrl) return '';
  return new URL(callbackUrl).searchParams.get('state') ?? '';
}

async function main() {
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const port = (mock.address() as any).port as number;
  const baseUrl = `http://127.0.0.1:${port}/api/v3.1`;

  const db = await import('../server/db/index.js');
  const { runMigrations } = await import('../server/db/migrate.js');
  const { sha256 } = await import('../server/lib/crypto.js');
  const { saveComposioSettings } = await import('../server/lib/composio-settings-store.js');
  const rbac = await import('../server/lib/rbac.js');
  const center = await import('../server/services/integration-center.js');
  const gateway = await import('../server/services/integration-gateway.js');
  await db.initDb();
  await runMigrations();
  await saveComposioSettings({ apiKey: MOCK_KEY, baseUrl }, null);

  const user = async (email: string, name: string) =>
    (
      await db.dbQuery<{ id: string }>(
        `INSERT INTO users (email, password_hash, name) VALUES ($1,'x',$2) RETURNING id`,
        [email, name],
      )
    ).rows[0]!.id;

  const alice = await user('alice@org-a.test', 'Alice');
  const bob = await user('bob@org-a.test', 'Bob');
  const vera = await user('vera@org-a.test', 'Vera');
  const carol = await user('carol@org-b.test', 'Carol');

  const org = async (name: string, slug: string, ownerId: string) =>
    (
      await db.dbQuery<{ id: string }>(
        `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
         VALUES ($1,$2,'free',$3,$4) RETURNING id`,
        [name, slug, ownerId, `workspace_${slug.replace(/-/g, '_')}`],
      )
    ).rows[0]!.id;
  const orgA = await org('Org A', 'org-a', alice);
  const orgB = await org('Org B', 'org-b', carol);
  const member = async (orgId: string, userId: string, role: string) =>
    db.dbQuery(`INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,$3)`, [orgId, userId, role]);
  await member(orgA, alice, 'owner');
  await member(orgA, bob, 'member');
  await member(orgA, vera, 'viewer');
  await member(orgB, carol, 'owner');

  await db.dbQuery(
    `INSERT INTO integrations (id, name, category, description, auth_type, config_schema, capabilities, sort_order, provider, toolkit_slug, auth_scheme)
     VALUES ('composio_gmail','Gmail','Communication','Composio Gmail','oauth2','[]'::jsonb,ARRAY[]::text[],910,'composio','gmail','OAUTH2')
     ON CONFLICT (id) DO NOTHING`,
  );

  section('Phase 2: permission matrix for individual authorization');
  check('member can start a personal connection', !(() => { try { rbac.assertConnectScopeAllowed('member', 'personal'); return false; } catch { return true; } })());
  check('member cannot start a shared workspace connection', (() => { try { rbac.assertConnectScopeAllowed('member', 'org_workspace'); return false; } catch (e: any) { return e.status === 403; } })());
  check('viewer cannot start any connection', (() => { try { rbac.assertConnectScopeAllowed('viewer', 'personal'); return false; } catch (e: any) { return e.status === 403; } })());
  check('admin can start a shared workspace connection', !(() => { try { rbac.assertConnectScopeAllowed('admin', 'org_workspace'); return false; } catch { return true; } })());
  check('admin can also start a personal connection', !(() => { try { rbac.assertConnectScopeAllowed('admin', 'personal'); return false; } catch { return true; } })());

  section('Phase 3: personal connect uses a unique Composio user id per Lumo user');
  const startAlice = await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: alice, toolkitSlug: 'gmail' });
  const aliceComposioId = lastLinkUserId;
  check('Alice connect link returns a redirect URL', Boolean(startAlice.redirectUrl));
  check('Alice Composio user id is bound to her Lumo user id', aliceComposioId === `user_${alice}`, aliceComposioId);
  check('callback URL carries a one-time state', Boolean(stateOf(lastLinkCallbackUrl)) && Boolean(lastLinkCallbackUrl?.includes('/composio/callback?state=')), lastLinkCallbackUrl);
  check('response does not expose the callback state', !JSON.stringify(startAlice).includes(stateOf(lastLinkCallbackUrl)));

  // A second start reuses Alice's pending row instead of creating a duplicate.
  await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: alice, toolkitSlug: 'gmail' });
  const pendingAlice = await db.dbQuery<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM integration_credentials WHERE org_id=$1 AND integration_id='composio_gmail' AND created_by=$2 AND status='pending'`,
    [orgA, alice],
  );
  check('repeated start reuses the same pending row', Number(pendingAlice.rows[0]?.n) === 1, pendingAlice.rows);

  const startBob = await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: bob, toolkitSlug: 'gmail' });
  check('Bob gets a different Composio user id', lastLinkUserId === `user_${bob}` && lastLinkUserId !== aliceComposioId, [lastLinkUserId, aliceComposioId]);
  check('Bob has his own linked account id', startBob.connectedAccountId !== startAlice.connectedAccountId, [startBob.connectedAccountId, startAlice.connectedAccountId]);
  const pendingBob = await db.dbQuery<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM integration_credentials WHERE org_id=$1 AND integration_id='composio_gmail' AND created_by=$2 AND status='pending'`,
    [orgA, bob],
  );
  check('Bob start did not overwrite Alice pending row', Number(pendingBob.rows[0]?.n) === 1);

  section('Phase 3: callback security');
  const bobState = stateOf(lastLinkCallbackUrl);
  const invalid = await center.completeComposioCallback({ state: 'not-a-real-state', connectedAccountId: startBob.connectedAccountId, status: 'success' }).catch((e) => e);
  check('invalid state is rejected', invalid instanceof Error && invalid.status === 400, invalid?.message);

  // Session mismatch: callback arrives with a different signed-in Lumo user.
  const mismatchState = stateOf(lastLinkCallbackUrl);
  const mismatch = await center.completeComposioCallback({
    state: mismatchState,
    connectedAccountId: startBob.connectedAccountId,
    status: 'success',
    sessionUserId: alice,
  }).catch((e) => e);
  check('callback from a different Lumo session is rejected', mismatch instanceof Error && mismatch.status === 403 && mismatch.code === 'connection_user_mismatch', { status: mismatch?.status, code: mismatch?.code });

  // Bob starts again (fresh state) and is denied by the provider.
  const deniedStart = await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: bob, toolkitSlug: 'gmail' });
  const denied = await center.completeComposioCallback({
    state: stateOf(lastLinkCallbackUrl),
    connectedAccountId: deniedStart.connectedAccountId,
    status: 'failed',
    error: 'access_denied',
    sessionUserId: bob,
  });
  check('denied authorization is recorded as failed, not connected', denied.ready === false && denied.status === 'failed' && Boolean(denied.error), denied);

  // Expired state.
  await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: alice, toolkitSlug: 'gmail' });
  const expiredState = stateOf(lastLinkCallbackUrl);
  await db.dbQuery(`UPDATE integration_oauth_states SET expires_at = now() - interval '1 minute' WHERE state_hash = $1`, [sha256(expiredState)]);
  const expired = await center.completeComposioCallback({
    state: expiredState,
    connectedAccountId: startAlice.connectedAccountId,
    status: 'success',
    sessionUserId: alice,
  }).catch((e) => e);
  check('expired state is rejected', expired instanceof Error && expired.status === 400 && /expired/i.test(expired.message), expired?.message);

  // Successful authorization for Alice (fresh state).
  const successStartAlice = await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: alice, toolkitSlug: 'gmail' });
  const successStateAlice = stateOf(lastLinkCallbackUrl);
  const successAlice = await center.completeComposioCallback({
    state: successStateAlice,
    connectedAccountId: successStartAlice.connectedAccountId,
    status: 'success',
    sessionUserId: alice,
  });
  check('Alice authorization is verified and connected', successAlice.ready === true && successAlice.status === 'connected', successAlice);
  check('verified account identity is stored', Boolean(successAlice.accountLabel), successAlice.accountLabel);

  const replay = await center.completeComposioCallback({
    state: successStateAlice,
    connectedAccountId: successStartAlice.connectedAccountId,
    status: 'success',
    sessionUserId: alice,
  }).catch((e) => e);
  check('replayed state is rejected', replay instanceof Error && replay.status === 400 && /already used/i.test(replay.message), replay?.message);

  // Account substitution: Alice's callback points to Bob's Composio account.
  const subStart = await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: alice, toolkitSlug: 'gmail' });
  const substituted = await center.completeComposioCallback({
    state: stateOf(lastLinkCallbackUrl),
    connectedAccountId: startBob.connectedAccountId,
    status: 'success',
    sessionUserId: alice,
  }).catch((e) => e);
  check('account substitution is rejected by ownership check', substituted instanceof Error && substituted.status === 403, { status: substituted?.status, message: substituted?.message });
  void subStart;

  // Bob completes his own authorization.
  const successStartBob = await center.beginComposioConnect({ orgId: orgA, ownership: 'personal', userId: bob, toolkitSlug: 'gmail' });
  const successBob = await center.completeComposioCallback({
    state: stateOf(lastLinkCallbackUrl),
    connectedAccountId: successStartBob.connectedAccountId,
    status: 'success',
    sessionUserId: bob,
  });
  check('Bob authorization is verified and connected', successBob.ready === true);

  section('Phase 3/4: each user sees and owns only their own account');
  const aliceList = await center.listConnections(orgA, alice);
  const bobList = await center.listConnections(orgA, bob);
  const veraList = await center.listConnections(orgA, vera);
  const carolList = await center.listConnections(orgB, carol);
  const aliceConnected = aliceList.filter((row) => row.status === 'connected');
  const bobConnected = bobList.filter((row) => row.status === 'connected');
  check('Alice sees her one connected personal account', aliceConnected.length === 1 && aliceConnected[0]!.connectionScope === 'personal', aliceConnected);
  check('Bob sees his one connected personal account', bobConnected.length === 1 && bobConnected[0]!.connectionScope === 'personal', bobConnected);
  check('Alice does not see Bob account', !aliceList.some((row) => row.id === bobConnected[0]!.id));
  check('Bob does not see Alice account', !bobList.some((row) => row.id === aliceConnected[0]!.id));
  check('a viewer with no account sees no personal account', veraList.length === 0, veraList);
  check('another organization sees nothing', carolList.length === 0, carolList);
  check('connection list includes toolkitSlug for reconnect', aliceConnected[0]!.toolkitSlug === 'gmail', aliceConnected[0]!.toolkitSlug);

  section('Phase 4: account management guards');
  const aliceCred = aliceConnected[0]!;
  const bobCred = bobConnected[0]!;
  const aliceAccess = await center.getConnectionAccess(orgA, aliceCred.id);
  const bobAccess = await center.getConnectionAccess(orgA, bobCred.id);
  check('connection access reports owner and scope', aliceAccess?.createdBy === alice && aliceAccess?.connectionScope === 'personal', aliceAccess);
  check('owner can test/disconnect own personal connection', !(() => { try { rbac.assertConnectionManageAllowed('member', bob, bobAccess!, 'integration.disconnect'); return false; } catch { return true; } })());
  check('another user cannot test/disconnect a personal connection', (() => { try { rbac.assertConnectionManageAllowed('admin', alice, bobAccess!, 'integration.disconnect'); return false; } catch (e: any) { return e.status === 403 && e.code === 'connection_user_mismatch'; } })());
  check('viewer cannot manage a personal connection', (() => { try { rbac.assertConnectionManageAllowed('viewer', alice, aliceAccess!, 'integration.disconnect'); return false; } catch (e: any) { return e.status === 403; } })());

  const preferredPersonal = await gateway
    .setWorkspacePreferredConnection(orgA, alice, 'composio_gmail', aliceCred.id)
    .catch((e) => e);
  check('a personal account cannot become the shared workspace preferred account', preferredPersonal instanceof Error && preferredPersonal.status === 400, preferredPersonal?.message);

  section('Phase 4: reconnect an expired account in place');
  await db.dbQuery(`UPDATE integration_credentials SET status='expired', status_reason='token expired' WHERE id=$1`, [aliceCred.id]);
  const reconnect = await center.beginComposioConnect({
    orgId: orgA,
    ownership: 'personal',
    userId: alice,
    toolkitSlug: 'gmail',
    credentialId: aliceCred.id,
  });
  const reconnectState = stateOf(lastLinkCallbackUrl);
  const reconnectDone = await center.completeComposioCallback({
    state: reconnectState,
    connectedAccountId: reconnect.connectedAccountId,
    status: 'success',
    sessionUserId: alice,
  });
  check('reconnect verifies the account', reconnectDone.ready === true);
  const aliceAfterReconnect = (await center.listConnections(orgA, alice)).filter((row) => row.status === 'connected');
  check('reconnect updates the same connection row', aliceAfterReconnect.length === 1 && aliceAfterReconnect[0]!.id === aliceCred.id, aliceAfterReconnect);

  const otherReconnect = await center.beginComposioConnect({
    orgId: orgA,
    ownership: 'personal',
    userId: bob,
    toolkitSlug: 'gmail',
    credentialId: aliceCred.id,
  }).catch((e) => e);
  check('another user cannot reconnect someone else\'s connection row', otherReconnect instanceof Error && (otherReconnect.status === 403 || otherReconnect.status === 404), otherReconnect?.status);

  section('Phase 6: agent account resolution and isolation');
  const agent = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO agents (org_id, name, instructions, status, created_by) VALUES ($1,'Mail Agent','help','active',$2) RETURNING id`,
      [orgA, alice],
    )
  ).rows[0]!.id;

  const resolvedAlice = await gateway.resolveWorkspaceConnection(orgA, 'composio_gmail', null, alice);
  const resolvedBob = await gateway.resolveWorkspaceConnection(orgA, 'composio_gmail', null, bob);
  check('Alice run resolves Alice account', resolvedAlice === aliceCred.id, resolvedAlice);
  check('Bob run resolves Bob account', resolvedBob === bobCred.id, resolvedBob);
  const noUser = await gateway.resolveWorkspaceConnection(orgA, 'composio_gmail', null, null).catch((e) => e);
  check('no caller user id never falls back to a personal account', noUser instanceof Error && noUser.status === 409 && noUser.code === 'integration_not_connected', { status: noUser?.status, code: noUser?.code });
  const veraResolve = await gateway.resolveWorkspaceConnection(orgA, 'composio_gmail', null, vera).catch((e) => e);
  check('a user with no account does not get another user\'s personal account', veraResolve instanceof Error && veraResolve.status === 409 && veraResolve.code === 'integration_not_connected', veraResolve?.code);

  const stealPreferred = await gateway
    .setAgentPreferredConnection(orgA, alice, agent, 'composio_gmail', bobCred.id)
    .catch((e) => e);
  check('an agent cannot be pointed at another user\'s personal account', stealPreferred instanceof Error && stealPreferred.status === 403, stealPreferred?.status);
  await gateway.setAgentPreferredConnection(orgA, alice, agent, 'composio_gmail', aliceCred.id);
  const resolvedAgent = await gateway.resolveWorkspaceConnection(orgA, 'composio_gmail', agent, alice);
  check('agent preferred account resolves for its owner', resolvedAgent === aliceCred.id, resolvedAgent);

  const stolenExecute = await gateway
    .executeViaGateway({
      workspaceId: orgA,
      userId: bob,
      credentialId: aliceCred.id,
      integrationId: 'composio_gmail',
      toolSlug: 'GMAIL_FETCH_EMAILS',
      args: {},
    })
    .catch((e) => e);
  check('execution with another user\'s explicit credential is blocked', stolenExecute instanceof Error && stolenExecute.status === 409 && stolenExecute.code === 'connection_required', { status: stolenExecute?.status, code: stolenExecute?.code });

  section('Phase 7: revoked account gives a connection-required error');
  await db.dbQuery(`UPDATE integration_credentials SET status='revoked', status_reason='Revoked by provider' WHERE id=$1`, [aliceCred.id]);
  const revokedResolve = await gateway.resolveWorkspaceConnection(orgA, 'composio_gmail', null, alice).catch((e) => e);
  check('revoked account is not resolved silently', revokedResolve instanceof Error && revokedResolve.status === 409, { status: revokedResolve?.status, code: revokedResolve?.code });
  const revokedExecute = await gateway
    .executeViaGateway({ workspaceId: orgA, userId: alice, credentialId: aliceCred.id, integrationId: 'composio_gmail', toolSlug: 'GMAIL_FETCH_EMAILS', args: {} })
    .catch((e) => e);
  check('revoked account execution returns a clear reconnect error', revokedExecute instanceof Error && revokedExecute.status === 409 && /reconnect|not connected/i.test(revokedExecute.message), revokedExecute?.message);

  section('Phase 4/5: disconnect and tenant isolation');
  const foreignDisconnect = await center.getConnectionAccess(orgB, bobCred.id);
  check('another organization cannot load a connection', foreignDisconnect === null, foreignDisconnect);
  const beforeDelete = deleteCalls;
  await center.revokeConnection(orgA, bob, bobCred.id);
  check('disconnect removes the account from the owner list', !(await center.listConnections(orgA, bob)).some((row) => row.id === bobCred.id));
  check('disconnect calls Composio to revoke/delete the account', deleteCalls > beforeDelete, { beforeDelete, deleteCalls });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) console.log('Failures:', failures.join('; '));

  await db.closeDb();
  mock.close();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  mock.close();
  process.exit(1);
});
