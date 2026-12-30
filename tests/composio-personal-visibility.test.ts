/**
 * Two-user visibility check for personal Composio Gmail connections.
 *
 * Real service code against an isolated PGlite database. No external call is
 * made. Two users share one workspace, and each has a personal Gmail
 * connection. The check confirms that each user sees only their own personal
 * connection, while a workspace-wide connection stays visible to both.
 *
 * Run: npx tsx tests/composio-personal-visibility.test.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data/test-composio-personal-visibility');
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

async function main() {
  const db = await import('../server/db/index.js');
  const { runMigrations } = await import('../server/db/migrate.js');
  const { encryptJson } = await import('../server/lib/crypto.js');
  const center = await import('../server/services/integration-center.js');
  await db.initDb();
  await runMigrations();

  const userA = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('alice@test.local', 'x', 'Alice', false) RETURNING id`,
    )
  ).rows[0]!;
  const userB = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('bob@test.local', 'x', 'Bob', false) RETURNING id`,
    )
  ).rows[0]!;
  const userC = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('carol@test.local', 'x', 'Carol', false) RETURNING id`,
    )
  ).rows[0]!;
  const org = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
       VALUES ('YKM school test', 'ykm-school-test', 'free', $1, 'workspace_ykm_school_test') RETURNING id`,
      [userA.id],
    )
  ).rows[0]!;

  await db.dbQuery(
    `INSERT INTO integrations (id, name, category, description, auth_type, config_schema, capabilities, sort_order, provider, toolkit_slug, auth_scheme)
     VALUES ('composio_gmail', 'gmail', 'Communication', 'Composio Gmail', 'oauth2', '[]'::jsonb, ARRAY[]::text[], 910, 'composio', 'gmail', 'OAUTH2')
     ON CONFLICT (id) DO UPDATE SET provider = 'composio', toolkit_slug = 'gmail'`,
  );

  const addConnection = async (ownerId: string, ownership: 'personal' | 'org_workspace', label: string) => {
    const metadata = {
      toolkit: 'gmail',
      ownership: {
        ownership,
        composioUserId: ownership === 'personal' ? `user_${ownerId}` : `org_${org.id}:integration_gmail`,
        toolkitSlug: 'gmail',
      },
    };
    const caId = `ca_${label}`;
    return (
      await db.dbQuery<{ id: string }>(
        `INSERT INTO integration_credentials
           (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by,
            external_account_id, account_label, last_verified_at)
         VALUES ($1, 'composio_gmail', $2, $3, 'connected', $4, $5, 'composio', 'composio', $5, $2, $6, now())
         RETURNING id`,
        [org.id, caId, encryptJson({}), JSON.stringify(metadata), ownerId, `${label}@example.test`],
      )
    ).rows[0]!.id;
  };

  section('Setup: two users, one workspace, personal and workspace Gmail connections');
  const aliceGmail = await addConnection(userA.id, 'personal', 'alice_gmail');
  const bobGmail = await addConnection(userB.id, 'personal', 'bob_gmail');
  const workspaceGmail = await addConnection(userA.id, 'org_workspace', 'workspace_gmail');

  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
  const aliceView = await center.listConnections(org.id, userA.id);
  const bobView = await center.listConnections(org.id, userB.id);
  const carolView = await center.listConnections(org.id, userC.id);

  section('Each user sees only their own personal Gmail connection');
  check('Alice sees her personal connection', ids(aliceView).includes(aliceGmail), ids(aliceView));
  check('Alice does not see Bob\'s personal connection', !ids(aliceView).includes(bobGmail), ids(aliceView));
  check('Bob sees his personal connection', ids(bobView).includes(bobGmail), ids(bobView));
  check('Bob does not see Alice\'s personal connection', !ids(bobView).includes(aliceGmail), ids(bobView));
  check('Carol sees neither personal connection', !ids(carolView).includes(aliceGmail) && !ids(carolView).includes(bobGmail), ids(carolView));

  section('Workspace connection stays visible, scope labels are reported');
  check('Alice sees the workspace connection', ids(aliceView).includes(workspaceGmail), ids(aliceView));
  check('Bob sees the workspace connection', ids(bobView).includes(workspaceGmail), ids(bobView));
  check(
    'personal connections report connectionScope personal',
    aliceView.find((row) => row.id === aliceGmail)?.connectionScope === 'personal' &&
      bobView.find((row) => row.id === bobGmail)?.connectionScope === 'personal',
    [aliceView.find((row) => row.id === aliceGmail)?.connectionScope, bobView.find((row) => row.id === bobGmail)?.connectionScope],
  );
  check(
    'connection owner names are set from the author',
    aliceView.find((row) => row.id === aliceGmail)?.connectionsOwner === 'Alice' &&
      bobView.find((row) => row.id === bobGmail)?.connectionsOwner === 'Bob',
    [aliceView.find((row) => row.id === aliceGmail)?.connectionsOwner, bobView.find((row) => row.id === bobGmail)?.connectionsOwner],
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) console.log('Failures:', failures.join('; '));

  await db.closeDb();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
