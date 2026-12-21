/**
 * Regression tests for the 502 crash: a checked-out PostgreSQL client that
 * emits 'error' must not be able to kill the API process.
 *
 * Run: npx tsx tests/db-resilience.test.ts
 */
import { EventEmitter } from 'node:events';
import { guardPoolClient } from '../server/db/index.js';
import { isDatabaseUnavailable } from '../server/lib/errors.js';

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
}

function fakeClient() {
  const released: boolean[] = [];
  const client = Object.assign(new EventEmitter(), {
    released,
    release(destroy?: boolean) {
      released.push(Boolean(destroy));
    },
  });
  return client;
}

// 1. A leased client always gets an error listener before any query runs.
{
  const client = fakeClient();
  guardPoolClient(client as any);
  check('leased pg client has an error listener', client.listenerCount('error') === 1);
}

// 2. The exact failure from the production log (write ECONNABORTED) is absorbed,
// releases the client for destruction, and does not throw.
{
  const client = fakeClient();
  guardPoolClient(client as any);
  let threw = false;
  try {
    client.emit('error', Object.assign(new Error('write ECONNABORTED'), { code: 'ECONNABORTED' }));
  } catch {
    threw = true;
  }
  check('ECONNABORTED on a leased client does not throw', !threw);
  check('broken client is destroyed, not returned to the pool', client.released[0] === true, client.released);
}

// 3. Guarding twice is a no-op (no duplicate listeners, no double release).
{
  const client = fakeClient();
  guardPoolClient(client as any);
  guardPoolClient(client as any);
  check('guard is idempotent', client.listenerCount('error') === 1);
  client.emit('error', new Error('socket hang up'));
  check('only one release for two guard calls', client.released.length === 1, client.released);
}

// 4. Real connectivity faults map to a retryable 503, not a generic 500.
{
  const cases = ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', '57P01', '08006'];
  check(
    'connection faults are detected',
    cases.every((code) => isDatabaseUnavailable(Object.assign(new Error('x'), { code }))),
  );
  check(
    'connection loss messages are detected',
    isDatabaseUnavailable(new Error('Connection terminated unexpectedly')) &&
      isDatabaseUnavailable(new Error('timeout exceeded when trying to connect')),
  );
}

// 5. Ordinary application errors must keep their existing handling.
{
  check('plain error is not a database outage', !isDatabaseUnavailable(new Error('Invalid email or password')));
  check('unique violation is not a database outage', !isDatabaseUnavailable(Object.assign(new Error('dup'), { code: '23505' })));
  check('null/undefined are safe', !isDatabaseUnavailable(null) && !isDatabaseUnavailable(undefined));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
