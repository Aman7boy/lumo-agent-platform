# 502 Bad Gateway — Root Cause Analysis

Date: 2026-12-11
App: Lumo (Express API on port 4000 + Vite client on port 3000)
Environment where observed: development/preview, PostgreSQL on Neon (pooled connection string)

## Summary

The 502 response came from the **Vite dev proxy**, not from Express, from Neon and not
from any AI provider. The Express API process had **crashed**. Vite then had no
upstream to forward `/api/*` to and answered `502 Bad Gateway`, which the browser
showed as `Request failed (502)`.

The crash itself was an **unhandled `error` event on a checked-out `pg` client**:
`write ECONNABORTED`. Node treats an unhandled `'error'` event as an uncaught
exception and terminates the process. The `pg` pool had no error listener for
clients in use, and the process had no `uncaughtException` guard, so one dropped
database socket killed the whole API.

## Failing endpoint and request path

Observed failing endpoints: every `/api/*` call after the crash, including
`/api/health`, `/api/auth/login` and `/api/providers`. The failure was not
endpoint-specific; it was process-level.

Request path:

```
Browser
  -> Vite dev server :3000            (server.proxy '/api' -> http://127.0.0.1:4000)
  -> Express API :4000                (process already dead: ECONNREFUSED)
  -> Vite proxy 'error' event
  -> HTTP 502 to the browser
```

Upstream service: Express API (`server/index.ts`) on `127.0.0.1:4000`.
Database: Neon PostgreSQL via `DATABASE_URL` (pg `Pool`).

## Evidence

API log (`data/server.log`) at the moment of the failure:

```
{"ts":"2026-12-11T10:14:22.545Z","level":"info","message":"api listening on http://0.0.0.0:4000"}
node:events:505
    throw er; // Unhandled 'error' event

Error: write ECONNABORTED
    at WriteWrap.onWriteComplete (node:internal/stream_base_commons:51:19)
    ...
    at Connection._send (.../node_modules/pg/lib/connection.js:175:24)
    at Connection.query (.../node_modules/pg/lib/connection.js:179:10)
Emitted 'error' event on Client instance at:
    at Client._handleErrorEvent (.../node_modules/pg/lib/client.js:422:10)
    at Connection.emit (node:events:514:28)
    at TLSSocket.reportStreamError (.../node_modules/pg/lib/connection.js:59:12)
```

After that point the API port was closed (`curl /health` returned `000`) and the
same URL through port 3000 returned `502`, which matches the user-visible error.

## Root cause

1. A TLS socket to Neon was aborted while `pg` was writing a query
   (`ECONNABORTED`). The most common trigger is a server/proxy idle timeout or a
   transient Neon/PgBouncer connection reset.
2. `pg` emits `'error'` on the affected `Client`. A client that is checked out of
   the pool had **no `'error'` listener**, so Node raised an uncaught exception.
3. `server/index.ts` had **no `uncaughtException` / `unhandledRejection` guard**, so
   the process exited.
4. `scripts/dev.mjs` used `tsx watch` and **did not restart the API on exit** and
   did not health-check it. `tsx watch` only reacts to file changes.
5. Vite's `/api` proxy emitted its own `'error'` event and answered the browser
   with a bare `502 Bad Gateway` page. The client could not decode it as JSON and
   fell back to `Request failed (502)`.

Secondary, unrelated uses of 502 (not the gateway error): provider/voice test
routes intentionally answer `502` when an upstream AI provider test fails
(`res.status(result.ok ? 200 : 502)`), and the AI provider test suite asserts
`502` for unreachable endpoints. Those responses carry a JSON body and do not kill
the process; they were left as designed.

## Why it was intermittent

The crash needed three conditions at once: an idle/aborted Neon socket, a client
checked out at that moment, and a query being written. That is why the app worked
for a while and then suddenly returned 502 on every request until a manual
restart.

## Fixes applied

| Area | File | Change |
| --- | --- | --- |
| DB client faults | `server/db/index.ts` | `guardPoolClient()` attaches an `'error'` listener to every checked-out client; logs the fault and destroys only that client. `releaseClient()` makes double release safe. Pool now sets `connectionTimeoutMillis: 10s`, `idleTimeoutMillis: 30s`, `keepAlive: true` and `application_name`. `pool.on('error')` handles idle-client resets. |
| Process lifecycle | `server/index.ts` | `uncaughtException` / `unhandledRejection` handlers log and keep serving; only more than 10 fatal errors in one minute exits for a supervised restart. HTTP `keepAliveTimeout` (65s), `headersTimeout` (66s), `requestTimeout` (300s) and a `clientError` handler avoid proxy/socket races. |
| Error mapping | `server/lib/errors.ts` | `isDatabaseUnavailable()` maps connection errors (`ECONNRESET`, `ECONNABORTED`, `ETIMEDOUT`, class `08`, `57P01`, ...) to **503 `database_unavailable`**, not 500. Body-parser errors map to 400/413. Aborted requests are ignored instead of answered. |
| Dev supervisor | `scripts/dev.mjs` | API is restarted on exit with backoff and health-checked every 5s (`/api/health/live`); a hung or dead API is replaced. `/api` proxy failures now return structured 503 JSON instead of a bare 502. |
| Client proxy | `vite.config.ts` | Proxy `error` handler returns `503 {"error":{"code":"api_unavailable",...}}` with `Retry-After: 2` when the API is unreachable. |
| Frontend message | `src/lib/api.ts` | Non-JSON 502/503/504 answers now show "The server is not reachable right now ... It may be restarting", for both normal and streaming requests. |

## Verification

Observed in this environment:

- `npx tsc -p tsconfig.json --noEmit` and `npx tsc -p tsconfig.client.json --noEmit`: pass (exit 0).
- `npx tsx tests/db-resilience.test.ts`: 10 passed, 0 failed. It covers the exact
  `ECONNABORTED` error being absorbed, client destruction, idempotent guarding and
  the 503 classification.
- Through the Vite proxy (`127.0.0.1:3000`):
  - `GET /api/health` -> `200 {"status":"ok","database":"ok"}`
  - `GET /api/health/ready` -> `200`
  - `GET /api/providers` without a session -> `401` JSON (reachable, not 502)
  - `POST /api/auth/login` (demo account) -> `200` with session, workspaces and CSRF token
- API stopped on purpose -> `GET /api/health` through Vite -> `503
  {"error":{"code":"api_unavailable",...}}` (previously a bare 502)
- API restarted -> health `200` again through both ports.

Not verified: the exact Neon socket reset could not be reproduced on demand, because
Neon's pooled endpoint hides other sessions from `pg_stat_activity`
(`pg_terminate_backend` of the app's backends returned 0). The fix for that path is
covered by the unit regression test and by the captured production log.

## Residual risks / notes

- `Dockerfile` and Hostinger run a **single** API process. The in-process rate
  limiter and job worker assume one process. Multiple Passenger processes with
  PGlite would corrupt the embedded data directory; managed Postgres is required
  for multi-process (`deploy/HOSTINGER.md` section 5b).
- Background jobs still run on the request worker; a hard crash can delay jobs by
  one poll cycle, but jobs are persisted in the database and are not lost.
- If a reverse proxy in front of the app has a shorter timeout than 300s, long
  agent streams can still be cut. Keep the proxy read timeout at least 300s.
- This analysis covers the gateway 502. Provider test endpoints deliberately return
  502 when the remote provider fails; that is a report of the provider, not a crash.
