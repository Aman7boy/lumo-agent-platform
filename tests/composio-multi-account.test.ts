/**
 * Composio multi-account selection tests.
 *
 * Real service code against an isolated PGlite database. No external call is
 * made; credentials are inserted directly. Verifies that a workspace with
 * several connected accounts for one Composio toolkit never gets a silent
 * random pick, and that the explicit workspace preferred account decides.
 *
 * Run: npx tsx tests/composio-multi-account.test.ts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('data/test-composio-multi-account');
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
  const gateway = await import('../server/services/integration-gateway.js');
  await db.initDb();
  await runMigrations();

  const owner = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, is_platform_admin) VALUES ('multi@test.local', 'x', 'Owner', true) RETURNING id`,
    )
  ).rows[0]!;
  const orgA = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
       VALUES ('Acme Multi', 'acme-multi', 'free', $1, 'workspace_acme_multi') RETURNING id`,
      [owner.id],
    )
  ).rows[0]!;
  const orgB = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO organizations (name, slug, plan_id, owner_user_id, integration_identity)
       VALUES ('Beta Multi', 'beta-multi', 'free', $1, 'workspace_beta_multi') RETURNING id`,
      [owner.id],
    )
  ).rows[0]!;

  await db.dbQuery(
    `INSERT INTO integrations (id, name, category, description, auth_type, config_schema, capabilities, sort_order, provider, toolkit_slug, auth_scheme)
     VALUES ('composio_gmail', 'Gmail', 'Communication', 'Composio Gmail', 'oauth2', '[]'::jsonb, ARRAY[]::text[], 910, 'composio', 'gmail', 'OAUTH2')
     ON CONFLICT (id) DO UPDATE SET provider = 'composio', toolkit_slug = 'gmail'`,
  );

  let counter = 0;
  const addCredential = async (orgId: string, label: string, status = 'connected') => {
    counter += 1;
    const name = `ca_${label}_${counter}`;
    const metadata = {
      toolkit: 'gmail',
      ownership: {
        ownership: 'org_workspace',
        composioUserId: `org_${orgId}:integration_gmail`,
        toolkitSlug: 'gmail',
      },
    };
    const id = (
      await db.dbQuery<{ id: string }>(
        `INSERT INTO integration_credentials
           (org_id, integration_id, name, credentials_enc, status, metadata, created_by, mode, provider, authorized_by,
            external_account_id, account_label, last_verified_at)
         VALUES ($1, 'composio_gmail', $2, $3, $4, $5, $6, 'composio', 'composio', $6, $2, $7, now())
         RETURNING id`,
        [orgId, name, encryptJson({}), status, JSON.stringify(metadata), owner.id, `${label}@example.test`],
      )
    ).rows[0]!.id;
    return id;
  };

  section('Single connected account resolves without a preference');
  const first = await addCredential(orgA.id, 'first');
  const resolvedSingle = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', null);
  check('one connected account is used', resolvedSingle === first, resolvedSingle);

  section('Several connected accounts need an explicit choice');
  const second = await addCredential(orgA.id, 'second');
  const ambiguous = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', null).catch((error) => error);
  check(
    'two connected accounts without a preference fail instead of picking one',
    ambiguous instanceof Error && ambiguous.status === 409 && ambiguous.code === 'integration_account_not_selected',
    { status: ambiguous?.status, code: ambiguous?.code, message: ambiguous?.message },
  );

  const beforeChoice = await center.listConnections(orgA.id);
  check('no connection is marked preferred before a choice', beforeChoice.every((row) => row.preferred === false), beforeChoice.map((row) => [row.id, row.preferred]));

  const set = await gateway.setWorkspacePreferredConnection(orgA.id, owner.id, 'composio_gmail', second);
  check('workspace preferred account is stored', set.integrationId === 'composio_gmail' && set.credentialId === second, set);
  const resolvedPreferred = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', null);
  check('gateway resolves the workspace preferred account', resolvedPreferred === second, resolvedPreferred);

  const afterChoice = await center.listConnections(orgA.id);
  check(
    'listConnections marks only the preferred account',
    afterChoice.find((row) => row.id === second)?.preferred === true && afterChoice.find((row) => row.id === first)?.preferred === false,
    afterChoice.map((row) => [row.id, row.preferred]),
  );

  section('Agent preferred account overrides the workspace choice');
  const agent = (
    await db.dbQuery<{ id: string }>(
      `INSERT INTO agents (org_id, name, instructions, status, created_by) VALUES ($1, 'Mail Agent', 'help', 'active', $2) RETURNING id`,
      [orgA.id, owner.id],
    )
  ).rows[0]!;
  await db.withTenant({ orgId: orgA.id }, async (q) => {
    await q.query(
      `INSERT INTO agent_integration_permissions (org_id, agent_id, integration_id, enabled, preferred_credential_id, created_by)
       VALUES ($1,$2,'composio_gmail',true,$3,$4)`,
      [orgA.id, agent.id, first, owner.id],
    );
  });
  const agentChoice = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', agent.id);
  check('agent preference wins over the workspace preference', agentChoice === first, agentChoice);
  const withoutAgent = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', null);
  check('other callers still use the workspace preference', withoutAgent === second, withoutAgent);

  section('Preferred account validation and tenant isolation');
  const expired = await addCredential(orgA.id, 'expired', 'expired');
  const invalid = await gateway.setWorkspacePreferredConnection(orgA.id, owner.id, 'composio_gmail', expired).catch((error) => error);
  check('a non-connected account cannot be preferred', invalid instanceof Error && invalid.status === 400, invalid?.status);
  const foreign = await gateway.setWorkspacePreferredConnection(orgB.id, owner.id, 'composio_gmail', first).catch((error) => error);
  check('another workspace cannot prefer this account', foreign instanceof Error && foreign.status === 404, foreign?.status);
  const otherResolve = await gateway.resolveWorkspaceConnection(orgB.id, 'composio_gmail', null).catch((error) => error);
  check('a workspace with no accounts still fails as not connected', otherResolve instanceof Error && otherResolve.status === 409 && otherResolve.code === 'integration_not_connected', otherResolve?.code);

  section('Clearing and revoking the preferred account');
  const cleared = await gateway.clearWorkspacePreferredCredential(orgA.id, owner.id, second);
  check('clear removes the preference for this connection', cleared.credentialId === null, cleared);
  const afterClear = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', null).catch((error) => error);
  check(
    'after clearing, several connected accounts fail again',
    afterClear instanceof Error && afterClear.status === 409 && afterClear.code === 'integration_account_not_selected',
    afterClear?.code,
  );

  await gateway.setWorkspacePreferredConnection(orgA.id, owner.id, 'composio_gmail', second);
  await center.revokeConnection(orgA.id, owner.id, second);
  const staleRows = await db.dbQuery<any>(
    'SELECT * FROM workspace_preferred_connections WHERE org_id = $1 AND integration_id = $2',
    [orgA.id, 'composio_gmail'],
  );
  check('revoking the preferred account removes the preference row', staleRows.rows.length === 0, staleRows.rows);
  const afterRevoke = await gateway.resolveWorkspaceConnection(orgA.id, 'composio_gmail', null);
  check('one remaining connected account is used again', afterRevoke === first, afterRevoke);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) console.log('Failures:', failures.join('; '));

  await db.closeDb();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
