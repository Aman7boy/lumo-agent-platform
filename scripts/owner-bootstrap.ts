/**
 * Platform owner bootstrap for development and controlled production setup.
 *
 *   npm run owner:bootstrap
 *   npm run owner:bootstrap -- owner@example.com
 *   npm run owner:bootstrap -- owner@example.com --yes --name "Owner Name"
 *
 * The command asks for the email and the password when they are not supplied.
 * The password is never echoed, never written to the database in plain text and
 * never logged. It is hashed with the application's existing scrypt helper
 * (`hashPassword` in server/lib/crypto.ts).
 *
 * Safety rules:
 *  - only the account whose email matches is promoted; public signup can never
 *    create an owner,
 *  - a different existing owner is never overwritten, demoted or replaced,
 *  - a rerun for the same owner is a no-op unless a new password is supplied,
 *  - replacing an existing password needs an explicit confirmation (or --yes),
 *  - no duplicate account is created on a rerun.
 *
 * Run against the same DATA_DIR / DATABASE_URL as the API, with the API stopped
 * (the embedded PGlite database accepts a single writer).
 */
import readline from 'node:readline';
import { closeDb, dbOne, dbQuery, initDb } from '../server/db/index.js';
import { runMigrations } from '../server/db/migrate.js';
import { bootstrapPlatformOwner, transferPlatformOwner } from '../server/services/security.js';
import { hashPassword, verifyPassword } from '../server/lib/crypto.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_OWNER_PASSWORD = 12;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((value) => value.startsWith('--')));
const positional = argv.filter((value) => !value.startsWith('--'));
const nameFlag = argv.find((value) => value.startsWith('--name='));
const assumeYes = flags.has('--yes') || flags.has('-y');
const resetPassword = flags.has('--reset-password');
const replaceOwner = flags.has('--replace-owner');

function fail(message: string): never {
  process.stderr.write(`\n${message}\n`);
  process.exit(1);
}

let rl: readline.Interface | null = null;
function lineReader(): readline.Interface {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  }
  return rl;
}

function readLine(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return new Promise((resolve) => lineReader().question(prompt, resolve));
  }
  crlfSafeWrite(prompt);
  return new Promise((resolve) => {
    const stdin = process.stdin;
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (chunk: string) => {
      stdin.pause();
      stdin.removeListener('data', onData);
      resolve(chunk.replace(/[\r\n]+$/, ''));
    };
    stdin.on('data', onData);
  });
}

function crlfSafeWrite(value: string) {
  process.stderr.write(value);
}

/** Reads a secret without echoing characters on a terminal. */
function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return readLine(prompt);
  process.stderr.write(prompt);
  return new Promise((resolve) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let input = '';
    const onData = (char: string) => {
      if (char === '\n' || char === '\r' || char === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stderr.write('\n');
        resolve(input);
        return;
      }
      if (char === '\u0003') {
        stdin.setRawMode(false);
        process.stderr.write('\n');
        process.exit(1);
      }
      if (char === '\u007f' || char === '\b') {
        if (input.length > 0) input = input.slice(0, -1);
        return;
      }
      input += char;
    };
    stdin.on('data', onData);
  });
}

async function confirm(question: string): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) {
    fail(
      'Refusing to replace an existing password without confirmation.\n' +
        'Run the command again in a terminal, or add --yes when you are sure.',
    );
  }
  const answer = (await readLine(`${question} [y/N] `)).trim().toLowerCase();
  return answer === 'y' || answer === 'yes';
}

function closeReader() {
  if (rl) {
    rl.close();
    rl = null;
  }
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return email;
  const visible = local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(local.length - 2, 1))}@${domain}`;
}

async function main() {
  let email = (positional[0] ?? process.env.PLATFORM_OWNER_EMAIL ?? '').trim().toLowerCase();
  if (!email) {
    email = (await readLine('Platform owner email: ')).trim().toLowerCase();
  }
  if (!email || !EMAIL_RE.test(email)) {
    fail('A valid email address is required.');
  }

  await initDb();
  await runMigrations();

  const ownerRows = await dbQuery<{ id: string; email: string }>(
    'SELECT id, email FROM users WHERE is_platform_owner = true LIMIT 1',
  );
  const currentOwner = ownerRows.rows[0] ?? null;
  let transferFrom: string | null = null;
  if (currentOwner && currentOwner.email.toLowerCase() !== email) {
    if (!replaceOwner) {
      fail(
        `A different platform owner already exists (${maskEmail(currentOwner.email)}).\n` +
          'This command does not overwrite or demote an existing owner.\n' +
          'Use that address, or add --replace-owner to move ownership to your address.',
      );
    }
    // Moving ownership is destructive for the old account, so the operator must
    // type the current address. --yes is the automation equivalent.
    if (!assumeYes) {
      const typed = (
        await readLine(`Type the current owner email (${currentOwner.email}) to confirm the transfer: `)
      )
        .trim()
        .toLowerCase();
      if (typed !== currentOwner.email.toLowerCase()) {
        fail('The confirmation address did not match. Nothing was changed.');
      }
    }
    transferFrom = currentOwner.email;
  }

  const existing = await dbOne<{
    id: string;
    email: string;
    is_platform_admin: boolean;
    is_platform_owner: boolean;
  }>('SELECT id, email, is_platform_admin, is_platform_owner FROM users WHERE lower(email) = $1', [email]);

  const name = (nameFlag ? nameFlag.slice('--name='.length) : email.split('@')[0]) || 'Platform Owner';

  // Password: environment variable for automation, otherwise an interactive
  // prompt. The password is never accepted as a command-line argument, because
  // process arguments are visible to other users on the host.
  let password = (process.env.PLATFORM_OWNER_PASSWORD ?? '').trim();
  let confirmedReplace = false;
  let changedPassword = false;
  let createdAccount = false;

  if (!existing) {
    if (!password) {
      password = await readHidden('New platform owner password (hidden): ');
      if (process.stdin.isTTY) {
        const again = await readHidden('Repeat the password (hidden): ');
        if (again !== password) fail('The two passwords do not match. No account was created.');
      }
    }
    if (password.length < MIN_OWNER_PASSWORD) {
      fail(`The password must be at least ${MIN_OWNER_PASSWORD} characters. No account was created.`);
    }
    const passwordHash = await hashPassword(password);
    await dbQuery(
      `INSERT INTO users (email, password_hash, name, is_platform_admin, is_platform_owner, email_verified_at, status)
       VALUES ($1, $2, $3, false, false, now(), 'active')`,
      [email, passwordHash, name],
    );
    createdAccount = true;
  } else if (!password) {
    const supplied = await readHidden(`New password for ${email} (hidden, Enter to keep the current one): `);
    password = supplied.trim();
    if (password) {
      if (password.length < MIN_OWNER_PASSWORD) {
        fail(`The password must be at least ${MIN_OWNER_PASSWORD} characters. Nothing was changed.`);
      }
      confirmedReplace = await confirm(`Replace the stored password for ${email}?`);
      if (!confirmedReplace) fail('Cancelled. Nothing was changed.');
    }
  } else if (!resetPassword) {
    // A rerun must not reset an existing password by accident, even when
    // PLATFORM_OWNER_PASSWORD is exported in the shell.
    password = '';
    process.stderr.write(
      'This account already has a password. It was not changed. Add --reset-password to replace it.\n',
    );
  }

  if (existing && password) {
    // An existing account is never reset silently, including when the password
    // came from PLATFORM_OWNER_PASSWORD.
    if (!confirmedReplace) {
      confirmedReplace = await confirm(`Replace the stored password for ${email}?`);
      if (!confirmedReplace) fail('Cancelled. Nothing was changed.');
    }
    const passwordHash = await hashPassword(password);
    await dbQuery('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [passwordHash, existing.id]);
    // Self-check: prove the stored hash verifies, without printing any secret.
    const stored = await dbOne<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [existing.id]);
    const verified = stored ? await verifyPassword(password, stored.password_hash) : false;
    if (!verified) fail('The password hash could not be verified after saving. Check the database.');
    changedPassword = true;
  }

  const wasOwner = Boolean(existing?.is_platform_owner && existing.is_platform_admin) && !transferFrom;
  const promoted =
    wasOwner && !changedPassword
      ? { id: existing!.id, email: existing!.email, alreadyConfigured: true }
      : transferFrom
        ? await transferPlatformOwner(email, transferFrom)
        : await bootstrapPlatformOwner(email, password || undefined, name, { allowRepeat: true });

  closeReader();
  process.stderr.write(
    [
      '',
      createdAccount ? `Created account ${promoted.email} (${promoted.id}).` : `Using existing account ${promoted.email} (${promoted.id}).`,
      transferFrom
        ? `Platform ownership moved from ${transferFrom} to ${promoted.email}.`
        : wasOwner && !changedPassword
          ? 'This account was already the platform owner. No change was made.'
          : 'This account now has platform owner and platform administrator rights.',
      createdAccount
        ? 'The password was set and stored as a scrypt hash.'
        : changedPassword
          ? 'The password was replaced and stored as a scrypt hash.'
          : 'The stored password was not changed.',
      'The plaintext password was never written to the database and never logged.',
      '',
      'Next steps:',
      `1. Put PLATFORM_OWNER_EMAIL=${promoted.email} in the API environment (.env), then restart the API.`,
      '2. Open /login and sign in with this email and the password you just set.',
      '3. Open /app/admin. The page is the Platform Owner Console.',
      '4. Enrol MFA before using sensitive owner operations.',
      '',
    ].join('\n'),
  );
}

main()
  .then(async () => {
    closeReader();
    await closeDb();
    process.exit(0);
  })
  .catch(async (error) => {
    closeReader();
    process.stderr.write(`\nOwner bootstrap failed: ${(error as Error).message}\n`);
    await closeDb().catch(() => {});
    process.exit(1);
  });
