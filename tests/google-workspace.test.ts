/**
 * Google Workspace integration tests.
 *
 * Mocked external Google endpoints, real database (PGlite) and real service
 * code. No live Google API call is made here; live API access requires real
 * Google OAuth credentials and a connected account (see the integration report).
 *
 * Run: npx tsx tests/google-workspace.test.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data/test-google-workspace');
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
let nextUserEmail = 'sales@acme.test';
let nextUserSub = 'google-sub-1';

function json(status: number, data: unknown) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const url = String(input);
  const method = String(init.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (init.headers) {
    for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value);
  }
  let body: any = init.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = body;
    }
  }
  calls.push({ url, method, headers, body });

  if (url.includes('oauth2.googleapis.com/token')) {
    const raw = typeof init.body === 'string' ? init.body : '';
    if (raw.includes('grant_type=refresh_token')) {
      return json(200, { access_token: 'at-refreshed', expires_in: 3600, token_type: 'Bearer' });
    }
    return json(200, {
      access_token: 'at-initial',
      refresh_token: 'rt-initial',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive',
    });
  }
  if (url.includes('oauth2.googleapis.com/revoke')) return json(200, {});
  if (url.includes('/userinfo')) return json(200, { sub: nextUserSub, email: nextUserEmail, name: 'Test User' });

  // Google discovery / reachability probes
  if (url.includes('/discovery/v1/apis/')) return json(200, { kind: 'discovery#restDescription' });
  if (url.includes('accounts.google.com')) return json(200, {});
  if (url.includes('sheets.googleapis.com/v4/spreadsheets') && method === 'POST' && !url.includes(':batchUpdate') && !url.includes(':append')) {
    return json(200, {
      spreadsheetId: 'sheet-new-1',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-new-1/edit',
      properties: { title: body?.properties?.title ?? 'Untitled' },
      sheets: body?.sheets?.length
        ? body.sheets.map((s: any, index: number) => ({
            properties: { sheetId: index + 1, title: s.properties.title, index, gridProperties: { rowCount: 1000, columnCount: 26 } },
          }))
        : [{ properties: { sheetId: 0, title: 'Sheet1', index: 0, gridProperties: { rowCount: 1000, columnCount: 26 } } }],
    });
  }
  if (url.includes('sheets.googleapis.com/v4/spreadsheets/sheet-new-1/values/') && method === 'PUT') {
    return json(200, { spreadsheetId: 'sheet-new-1', updatedRange: 'Sheet1!A1:D1', updatedRows: 1, updatedColumns: 4, updatedCells: 4 });
  }
  if (url.includes('sheets.googleapis.com/v4/spreadsheets/sheet-new-1/values/') && url.includes(':append')) {
    return json(200, { tableRange: 'Sheet1!A1:D5', updates: { updatedRange: 'Sheet1!A6:D6', updatedRows: 1, updatedCells: 4 } });
  }
  if (url.includes('sheets.googleapis.com/v4/spreadsheets/sheet-new-1/values/') && method === 'GET') {
    return json(200, {
      range: 'Sales!A1:D3',
      majorDimension: 'ROWS',
      values: [
        ['customer', 'product', 'amount'],
        ['Alice', 'Widget', '120'],
        ['Bob', 'Gadget', '80'],
      ],
    });
  }
  if (url.includes('sheets.googleapis.com/v4/spreadsheets/sheet-new-1') && method === 'GET') {
    return json(200, {
      spreadsheetId: 'sheet-new-1',
      properties: { title: 'December Sales', locale: 'en_US', timeZone: 'UTC' },
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet-new-1/edit',
      sheets: [
        {
          properties: {
            sheetId: 0,
            title: 'Sales',
            index: 0,
            sheetType: 'GRID',
            gridProperties: { rowCount: 1000, columnCount: 26, frozenRowCount: 0, frozenColumnCount: 0 },
          },
        },
      ],
    });
  }
  if (url.includes('sheets.googleapis.com') && url.includes(':batchUpdate')) return json(200, { replies: [{ addSheet: { properties: { sheetId: 5, title: 'New', index: 1 } } }] });
  if (url.includes('/drive/v3/about')) return json(200, { user: { emailAddress: 'sales@acme.test', displayName: 'Sales' } });
  if (url.includes('/upload/drive/v3/files')) {
    return json(200, { id: 'file-upload-1', name: 'report.txt', mimeType: 'text/plain', size: '11', webViewLink: 'https://drive.google.com/file/d/file-upload-1/view' });
  }
  if (url.includes('/drive/v3/files') && url.includes('/permissions') && method === 'POST') {
    return json(200, { id: 'perm-1', type: body?.type, role: body?.role, emailAddress: body?.emailAddress });
  }
  if (url.includes('/drive/v3/files') && url.includes('/permissions')) return json(200, { permissions: [{ id: 'perm-1', type: 'user', role: 'reader', emailAddress: 'x@acme.test' }] });
  if (url.includes('/drive/v3/files') && method === 'POST' && url.includes('/copy')) {
    return json(200, { id: 'file-copy-1', name: 'Copy', webViewLink: 'https://drive.google.com/file/d/file-copy-1/view' });
  }
  if (url.includes('/drive/v3/files') && method === 'POST') {
    return json(200, { id: 'folder-1', name: body?.name, mimeType: body?.mimeType, webViewLink: 'https://drive.google.com/drive/folders/folder-1' });
  }
  if (url.includes('/drive/v3/files') && (method === 'PATCH' || method === 'DELETE')) {
    return json(200, { id: 'file-1', name: body?.name ?? 'File', parents: ['folder-1'], webViewLink: 'https://drive.google.com/file/d/file-1/view' });
  }
  if (url.includes('/drive/v3/files/file-1') && url.includes('alt=media')) {
    return new Response(Buffer.from('hello drive'), { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  if (url.includes('/drive/v3/files/file-1') && method === 'GET') {
    return json(200, { id: 'file-1', name: 'Report', mimeType: 'text/plain', size: '11', modifiedTime: '2026-12-01T00:00:00.000Z', webViewLink: 'https://drive.google.com/file/d/file-1/view' });
  }
  if (url.includes('/drive/v3/files') && method === 'GET') {
    return json(200, {
      files: [
        { id: 'sheet-new-1', name: 'December Sales', mimeType: 'application/vnd.google-apps.spreadsheet', modifiedTime: '2026-12-17T10:00:00.000Z', webViewLink: 'https://docs.google.com/spreadsheets/d/sheet-new-1/edit' },
        { id: 'folder-1', name: 'Reports', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-12-17T09:00:00.000Z' },
      ],
    });
  }
  return json(404, { error: { message: `unhandled mock route ${method} ${url}` } });
};

async function main() {
  const db = await import('../server/db/index.js');
  const { runMigrations } = await import('../server/db/migrate.js');
  const { encryptJson, decryptJson } = await import('../server/lib/crypto.js');
  await db.initDb();
  await runMigrations();

  const owner = (await db.dbQuery<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('owner@test.local', 'x', 'Owner', true) RETURNING id`,
  )).rows[0]!;
  const orgA = (await db.dbQuery<{ id: string }>(
    `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
     VALUES ('Acme A', 'acme-a', 'free', $1, 'workspace_acme_a') RETURNING id`,
    [owner.id],
  )).rows[0]!;
  const orgB = (await db.dbQuery<{ id: string }>(
    `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
     VALUES ('Beta B', 'beta-b', 'free', $1, 'workspace_beta_b') RETURNING id`,
    [owner.id],
  )).rows[0]!;

  const gwConfig = await import('../server/services/google-workspace-config.js');
  const gw = await import('../server/services/google-workspace.js');
  const center = await import('../server/services/integration-center.js');
  const connectors = await import('../server/services/google-connectors.js');
  const gateway = await import('../server/services/integration-gateway.js');
  const permissions = await import('../server/lib/permissions.js');

  section('Configuration validation, secret protection and status');
  const incomplete = await gwConfig.saveGoogleConfig(owner.id, { clientId: 'bad', sheetsApiEnabled: true, driveApiEnabled: true });
  check('invalid client id is reported', incomplete.validationIssues.some((issue) => issue.key === 'clientId'), incomplete.validationIssues);
  check('incomplete config is not complete', !incomplete.config.complete && incomplete.config.status !== 'ready');
  const saved = await gwConfig.saveGoogleConfig(owner.id, {
    clientId: '123456789012-demo.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-secret-for-tests',
    redirectUri: 'https://lumo.test/api/integrations/oauth/callback',
    sheetsApiEnabled: true,
    driveApiEnabled: true,
  });
  check('complete configuration is ready', saved.config.complete && saved.config.status === 'ready', saved.config);
  check('client secret is never returned', !JSON.stringify(saved).includes('GOCSPX-secret-for-tests') && saved.config.clientSecretSet === true && !('clientSecret' in saved.config));
  check('derived scopes include Sheets and Drive', saved.config.effectiveScopes.includes('https://www.googleapis.com/auth/spreadsheets') && saved.config.effectiveScopes.includes('https://www.googleapis.com/auth/drive'));
  const rawRow = await db.dbOne<any>(`SELECT secrets_enc, secret_hints FROM service_providers WHERE category = 'google_workspace' AND org_id IS NULL`);
  check('client secret is encrypted at rest', Boolean(rawRow?.secrets_enc) && !String(rawRow.secrets_enc).includes('GOCSPX-secret-for-tests') && decryptJson<any>(rawRow.secrets_enc).clientSecret === 'GOCSPX-secret-for-tests');
  check('secret hint is masked', String(rawRow?.secret_hints?.clientSecret ?? '').startsWith('••'));

  const testCfg = await gwConfig.testGoogleConfiguration(owner.id, {});
  check('configuration test validates and probes endpoints', testCfg.ok === true, testCfg.message);

  const myself = await gwConfig.getGoogleRuntime();
  check('OAuth runtime resolves stored configuration', myself.source === 'database' && myself.clientId === '123456789012-demo.apps.googleusercontent.com');

  section('OAuth authorization, PKCE, callback and encrypted token storage');
  const started = await gw.startGoogleConnect(orgA.id, owner.id, {});
  const authUrl = new URL((started as any).authorizationUrl);
  check('authorization URL uses Google endpoint', authUrl.origin + authUrl.pathname === 'https://accounts.google.com/o/oauth2/v2/auth');
  check('authorization URL carries PKCE and state', authUrl.searchParams.get('code_challenge_method') === 'S256' && Boolean(authUrl.searchParams.get('code_challenge')) && Boolean(authUrl.searchParams.get('state')));
  check('authorization URL requests Sheets and Drive scopes', (authUrl.searchParams.get('scope') ?? '').includes('/auth/spreadsheets') && (authUrl.searchParams.get('scope') ?? '').includes('/auth/drive'));
  check('offline access requested for refresh token', authUrl.searchParams.get('access_type') === 'offline');

  nextUserEmail = 'sales@acme.test';
  nextUserSub = 'google-sub-1';
  const completed = await center.completeOAuth({ state: authUrl.searchParams.get('state')!, code: 'auth-code-1' });
  const connectionA1 = completed.connectionId;
  check('OAuth callback creates a connected credential', Boolean(connectionA1) && completed.integrationId === 'google_workspace');
  const credRow = await db.dbOne<any>('SELECT * FROM integration_credentials WHERE id = $1', [connectionA1]);
  check('tokens are encrypted at rest', credRow && !String(credRow.credentials_enc).includes('at-initial') && !String(credRow.credentials_enc).includes('rt-initial'));
  const decrypted = decryptJson<any>(credRow.credentials_enc);
  check('access and refresh tokens stored', decrypted.access_token === 'at-initial' && decrypted.refresh_token === 'rt-initial');
  check('account email stored and status connected', credRow.account_label === 'sales@acme.test' && credRow.status === 'connected');
  check('token expiry recorded', Boolean(credRow.token_expires_at));

  const replay = await center.completeOAuth({ state: authUrl.searchParams.get('state')!, code: 'auth-code-1' }).catch((error) => error);
  check('OAuth state cannot be replayed', replay instanceof Error && /already used/i.test(replay.message), (replay as Error).message);

  section('Google Workspace tool registration and approval defaults');
  const tools = await db.withTenant({ orgId: orgA.id }, async (q) =>
    (await q.query<any>(`SELECT key, name, category, integration_id, schema, config, requires_approval FROM tools WHERE org_id = $1 AND integration_id = 'google_workspace' ORDER BY key`, [orgA.id])).rows,
  );
  check('one tool per Google operation is registered', tools.length === connectors.GOOGLE_WORKSPACE_OPERATION_COUNT, { count: tools.length, expected: connectors.GOOGLE_WORKSPACE_OPERATION_COUNT });
  const byKey = new Map(tools.map((tool) => [tool.key, tool]));
  for (const key of ['google_sheets_create', 'google_sheets_read', 'google_sheets_update', 'google_sheets_append', 'google_sheets_search_records', 'google_sheets_delete', 'google_sheets_format', 'google_sheets_freeze', 'google_drive_list', 'google_drive_search', 'google_drive_upload', 'google_drive_download', 'google_drive_create_folder', 'google_drive_move', 'google_drive_share', 'google_drive_delete']) {
    check(`tool ${key} exists`, byKey.has(key));
  }
  check('all tools are in Google Workspace category', tools.every((tool) => tool.category === 'Google Workspace'));
  check('reads run without approval', byKey.get('google_sheets_read')?.requires_approval === false && byKey.get('google_drive_list')?.requires_approval === false);
  check('appends and creates run without approval by default', byKey.get('google_sheets_append')?.requires_approval === false && byKey.get('google_sheets_create')?.requires_approval === false);
  check('updates require approval by default', byKey.get('google_sheets_update')?.requires_approval === true && byKey.get('google_drive_rename')?.requires_approval === true);
  check('deletes require approval by default', byKey.get('google_sheets_delete')?.requires_approval === true && byKey.get('google_drive_delete')?.requires_approval === true);
  check('sharing changes require approval by default', byKey.get('google_drive_share')?.requires_approval === true && byKey.get('google_drive_remove_permission')?.requires_approval === true);
  check('tool schema and output schema are stored', byKey.get('google_sheets_create')?.schema?.required?.includes('title') && Boolean(byKey.get('google_sheets_create')?.config?.outputSchema));
  check('tools hold no connection id or token', tools.every((tool) => !String(JSON.stringify(tool.config)).includes('at-initial') && tool.config.integrationId === 'google_workspace'));

  section('Multiple Google accounts, agent access and account choice');
  nextUserEmail = 'finance@acme.test';
  nextUserSub = 'google-sub-2';
  const start2 = await gw.startGoogleConnect(orgA.id, owner.id, {});
  const auth2 = new URL((start2 as any).authorizationUrl);
  const completed2 = await center.completeOAuth({ state: auth2.searchParams.get('state')!, code: 'auth-code-2' });
  const connectionA2 = completed2.connectionId;
  const connections = await gw.listGoogleConnections(orgA.id);
  check('multiple Google accounts per workspace are stored', connections.length === 2 && connections.some((c) => c.accountEmail === 'finance@acme.test') && connections.some((c) => c.accountEmail === 'sales@acme.test'));

  const agent = (await db.dbQuery<{ id: string }>(
    `INSERT INTO agents (org_id, name, instructions, status, created_by) VALUES ($1, 'Sales Agent', 'help', 'active', $2) RETURNING id`,
    [orgA.id, owner.id],
  )).rows[0]!;
  const afterAccess = await gw.setAgentGoogleAccess(orgA.id, owner.id, agent.id, { enabled: true, credentialId: connectionA2 });
  const agentRow = afterAccess.agents.find((item: any) => item.id === agent.id);
  check('agent access enables integration and preferred account', agentRow?.enabled === true && agentRow?.preferredCredentialId === connectionA2);
  const assignedTools = await db.withTenant({ orgId: orgA.id }, async (q) =>
    Number((await q.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM agent_tools WHERE agent_id = $1', [agent.id])).rows[0]!.n),
  );
  check('enabling Google access assigns all Google tools to the agent', assignedTools === tools.length, { assignedTools, tools: tools.length });
  const preferred = await gateway.resolveWorkspaceConnection(orgA.id, 'google_workspace', agent.id);
  check('gateway resolves the preferred Google account for the agent', preferred === connectionA2);
  const fallback = await gateway.resolveWorkspaceConnection(orgA.id, 'google_workspace', null);
  check('gateway picks a connected account when no preference exists', Boolean(fallback));
  await permissions.verifyToolPermission({ workspaceId: orgA.id, agentId: agent.id, integrationId: 'google_workspace' });
  check('permission service allows the enabled agent', true);

  section('Strict tenant isolation');
  const orgBConnections = await gw.listGoogleConnections(orgB.id);
  check('other workspace sees no Google connections', orgBConnections.length === 0);
  const orgBTools = await db.withTenant({ orgId: orgB.id }, async (q) =>
    Number((await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tools WHERE org_id = $1`, [orgB.id])).rows[0]!.n),
  );
  check('other workspace has no Google tools', orgBTools === 0);
  const crossLoad = await import('../server/services/integrations.js').then((m) => m.loadCredential(orgB.id, connectionA1)).catch((error) => error);
  check('other workspace cannot load the connection by id', crossLoad instanceof Error && /not found/i.test(crossLoad.message), (crossLoad as Error).message);
  const crossResolve = await gateway.resolveWorkspaceConnection(orgB.id, 'google_workspace', null).catch((error) => error);
  check('other workspace cannot resolve a Google connection', crossResolve instanceof Error && crossResolve.status === 409);
  const crossOperation = await gw.runGoogleConnectionOperation(orgB.id, connectionA1, 'drive_browse', {}).catch((error) => error);
  check('other workspace cannot run operations on the connection', crossOperation instanceof Error && crossOperation.status === 404);
  const crossPreference = await gw.setAgentGoogleAccess(orgB.id, owner.id, agent.id, { enabled: true, credentialId: connectionA1 }).catch((error) => error);
  check('other workspace cannot attach another workspace agent', crossPreference instanceof Error && crossPreference.status === 404);

  section('Token refresh');
  const refreshed = await gw.refreshGoogleAccount(orgA.id, owner.id, connectionA1);
  const afterRefresh = decryptJson<any>((await db.dbOne<any>('SELECT credentials_enc FROM integration_credentials WHERE id = $1', [connectionA1])).credentials_enc);
  check('refresh updates access token and keeps refresh token', refreshed.ok && afterRefresh.access_token === 'at-refreshed' && afterRefresh.refresh_token === 'rt-initial');
  await db.withTenant({ orgId: orgA.id }, async (q) => {
    await q.query(`UPDATE integration_credentials SET token_expires_at = now() - interval '1 hour' WHERE id = $1`, [connectionA1]);
  });
  const ensured = await center.ensureFreshCredentials(orgA.id, {
    id: connectionA1,
    integration_id: 'google_workspace',
    credentials: afterRefresh,
    token_expires_at: new Date(Date.now() - 3_600_000).toISOString(),
  });
  check('ensureFreshCredentials refreshes an expired access token', ensured.access_token === 'at-refreshed');

  section('Google Sheets operations (mocked Google endpoints)');
  const creds = { access_token: 'mock-access-token' };
  const create = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_create', {
    title: 'December Sales',
    headers: ['customer', 'product', 'amount', 'payment status'],
  })) as any;
  check('sheets_create creates spreadsheet and writes headers', create.spreadsheetId === 'sheet-new-1' && create.headersWritten === true && create.spreadsheetUrl.includes('sheet-new-1'));
  const createCall = calls.find((call) => call.url.endsWith('/v4/spreadsheets') && call.method === 'POST' && call.body?.properties?.title === 'December Sales');
  check('sheets_create calls official Sheets API with title and headers', Boolean(createCall) && calls.some((call) => call.url.includes('/values/') && call.method === 'PUT' && call.body?.values?.[0]?.length === 4));

  const read = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_read', { spreadsheetId: 'sheet-new-1', range: 'Sales!A1:D3' })) as any;
  check('sheets_read returns actual range values', read.values.length === 3 && read.values[1][0] === 'Alice');
  const append = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_append', { spreadsheetId: 'sheet-new-1', range: 'Sales!A1', values: ['Carol', 'Thing', 50, 'paid'] })) as any;
  check('sheets_append appends a row', append.appended === true && append.updatedRange === 'Sheet1!A6:D6', { append, call: calls.filter((call) => call.url.includes(':append')).pop() });
  const update = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_update', { spreadsheetId: 'sheet-new-1', range: 'Sales!A2', values: [['Updated']] })) as any;
  check('sheets_update updates a range', update.updatedRows === 1 && update.updatedCells === 4);
  const search = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_search_records', { spreadsheetId: 'sheet-new-1', query: 'alice', range: 'Sales!A1:D3' })) as any;
  check('sheets_search_records finds matching rows with headers', search.count === 1 && search.matches[0].record.customer === 'Alice');
  const listWorksheets = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_list_worksheets', { spreadsheetId: 'sheet-new-1' })) as any;
  check('sheets_list_worksheets lists worksheets', listWorksheets.worksheets[0].title === 'Sales');
  const createWs = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_create_worksheet', { spreadsheetId: 'sheet-new-1', title: 'New' })) as any;
  check('sheets_create_worksheet calls batchUpdate addSheet', createWs.sheetId === 5);
  await connectors.googleWorkspaceConnector.execute(creds, 'sheets_format', { spreadsheetId: 'sheet-new-1', sheet: 'Sales', range: 'A1:D1', bold: true, fontSize: 12, backgroundColor: '#FFEE00' });
  const formatCall = calls.filter((call) => call.url.includes(':batchUpdate')).pop();
  check('sheets_format sends repeatCell with bold, font size and background', formatCall?.body?.requests?.[0]?.repeatCell?.cell?.userEnteredFormat?.textFormat?.bold === true && formatCall?.body?.requests?.[0]?.repeatCell?.cell?.userEnteredFormat?.backgroundColorStyle?.rgbColor?.red > 0.9);
  await connectors.googleWorkspaceConnector.execute(creds, 'sheets_freeze', { spreadsheetId: 'sheet-new-1', sheet: 'Sales', frozenRows: 1, frozenColumns: 2 });
  const freezeCall = calls.filter((call) => call.url.includes(':batchUpdate')).pop();
  check('sheets_freeze sets frozen rows and columns', freezeCall?.body?.requests?.[0]?.updateSheetProperties?.properties?.gridProperties?.frozenRowCount === 1 && freezeCall?.body?.requests?.[0]?.updateSheetProperties?.properties?.gridProperties?.frozenColumnCount === 2);
  await connectors.googleWorkspaceConnector.execute(creds, 'sheets_set_column_width', { spreadsheetId: 'sheet-new-1', sheet: 'Sales', startColumn: 0, width: 180 });
  const widthCall = calls.filter((call) => call.url.includes(':batchUpdate')).pop();
  check('sheets_set_column_width updates column pixel size', widthCall?.body?.requests?.[0]?.updateDimensionProperties?.properties?.pixelSize === 180);
  const sortOut = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_sort', { spreadsheetId: 'sheet-new-1', sheet: 'Sales', range: 'A2:C3', column: 2, order: 'DESCENDING' })) as any;
  check('sheets_sort sends sortRange', sortOut.sorted === true);
  await connectors.googleWorkspaceConnector.execute(creds, 'sheets_clear', { spreadsheetId: 'sheet-new-1', range: 'Sales!A2:D2' });
  check('sheets_clear calls values:clear', calls.some((call) => call.url.includes(':clear') && call.method === 'POST'));
  const copyOut = (await connectors.googleWorkspaceConnector.execute(creds, 'sheets_copy', { spreadsheetId: 'sheet-new-1', name: 'Copy of December Sales' })) as any;
  check('sheets_copy copies through Drive', copyOut.spreadsheetId === 'file-copy-1');

  section('Google Drive operations (mocked Google endpoints)');
  const list = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_list', {})) as any;
  check('drive_list returns files with folder and spreadsheet flags', list.count === 2 && list.files.some((f: any) => f.isGoogleSheet) && list.files.some((f: any) => f.isFolder));
  const browse = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_browse', { folderId: 'root' })) as any;
  check('drive_browse separates folders and files', browse.folders.length === 1 && browse.files.length === 1);
  const folder = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_create_folder', { name: 'Reports' })) as any;
  check('drive_create_folder creates folder', folder.id === 'folder-1');
  const upload = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_upload', { name: 'report.txt', content: 'hello world', mimeType: 'text/plain' })) as any;
  const uploadCall = calls.find((call) => call.url.includes('/upload/drive/v3/files'));
  check('drive_upload sends multipart binary upload', upload.id === 'file-upload-1' && String(uploadCall?.headers['content-type']).startsWith('multipart/related; boundary='));
  const download = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_download', { fileId: 'file-1' })) as any;
  check('drive_download returns file content', download.text === 'hello drive' && download.sizeBytes === 11);
  const share = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_share', { fileId: 'file-1', role: 'reader', type: 'user', emailAddress: 'client@example.com' })) as any;
  check('drive_share creates a scoped permission (not public)', share.permissionId === 'perm-1' && share.type === 'user' && calls.some((call) => call.url.includes('/permissions') && call.method === 'POST' && call.body?.role === 'reader'));
  const folderMove = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_move', { fileId: 'file-1', folderId: 'folder-1' })) as any;
  check('drive_move calls files.update with addParents', folderMove.id === 'file-1' && calls.some((call) => call.url.includes('addParents=folder-1')));
  const del = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_delete', { fileId: 'file-1', permanent: true })) as any;
  check('drive_delete permanent calls DELETE', del.deleted === true && del.permanent === true && calls.some((call) => call.method === 'DELETE' && call.url.includes('/drive/v3/files/file-1')));
  const trash = (await connectors.googleWorkspaceConnector.execute(creds, 'drive_delete', { fileId: 'file-1' })) as any;
  check('drive_delete default moves to trash', trash.permanent === false && calls.some((call) => call.method === 'PATCH' && call.body?.trashed === true));

  section('Connector validation and error handling');
  const badRange = await connectors.googleWorkspaceConnector.execute(creds, 'sheets_read', { spreadsheetId: 'sheet-new-1', range: 'not a range!' }).catch((error) => error);
  check('invalid A1 range is rejected', badRange instanceof Error && badRange.status === 400);
  check('A1 parsing handles sheet names and ranges', connectors.parseA1('Sales!A1:D5').startRowIndex === 0 && connectors.parseA1('Sales!A1:D5').endRowIndex === 5 && connectors.parseA1('B2').startColumnIndex === 1);
  const unknownOp = await connectors.googleWorkspaceConnector.execute(creds, 'sheets_nope', {}).catch((error) => error);
  check('unknown operation is rejected', unknownOp instanceof Error && /Unsupported/.test(unknownOp.message));

  const previousFetch = globalThis.fetch;
  (globalThis as any).fetch = async () => json(401, { error: { message: 'Invalid Credentials' } });
  const unauthorized = await connectors.googleWorkspaceConnector.execute(creds, 'sheet' + 's_read', { spreadsheetId: 'x', range: 'A1' }).catch((error) => error);
  check('401 from Google becomes reconnect error', unauthorized instanceof Error && unauthorized.status === 409 && unauthorized.code === 'integration_expired');
  (globalThis as any).fetch = previousFetch;

  await gwConfig.saveGoogleConfig(owner.id, { driveApiEnabled: false, sheetsApiEnabled: true });
  const driveDisabled = await connectors.googleWorkspaceConnector.execute(creds, 'drive_list', {}).catch((error) => error);
  check('disabled Drive API blocks Drive operations', driveDisabled instanceof Error && driveDisabled.status === 400);
  await gwConfig.saveGoogleConfig(owner.id, { driveApiEnabled: true, sheetsApiEnabled: true });

  section('Disconnect and revocation');
  await gw.disconnectGoogleAccount(orgA.id, owner.id, connectionA1);
  const remainingAfterFirst = await gw.listGoogleConnections(orgA.id);
  check('disconnecting one account keeps the other account', remainingAfterFirst.length === 1 && remainingAfterFirst[0]!.accountEmail === 'finance@acme.test');
  const toolsAfterFirst = await db.withTenant({ orgId: orgA.id }, async (q) =>
    Number((await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tools WHERE org_id = $1 AND integration_id = 'google_workspace'`, [orgA.id])).rows[0]!.n),
  );
  check('Google tools remain while another account is connected', toolsAfterFirst === tools.length);
  await gw.disconnectGoogleAccount(orgA.id, owner.id, connectionA2);
  const remainingAfterAll = await gw.listGoogleConnections(orgA.id);
  const toolsAfterAll = await db.withTenant({ orgId: orgA.id }, async (q) =>
    Number((await q.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tools WHERE org_id = $1 AND integration_id = 'google_workspace'`, [orgA.id])).rows[0]!.n),
  );
  check('disconnecting the last account removes its tools', remainingAfterAll.length === 0 && toolsAfterAll === 0);
  check('revocation endpoint was called for disconnected tokens', calls.some((call) => call.url.includes('/revoke')));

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
