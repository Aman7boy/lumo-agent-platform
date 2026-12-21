# Incident Report — "Request Failed (403)" in Preview

Date: 2026-12-15. Method: evidence first. No app code changed in this incident pass.

## Answer in one paragraph

The words "Request Failed (403)" do not come from the API. They come from
the browser app at `src/lib/api.ts:190`. That line runs only when the server
replies 403 with a body that is **not** the API error envelope (no
`error.message`). In the live log of 295 traced API requests there are
**0 API 403s**. So the 403 in your browser is made **before** the request
reaches the API — by the preview path. The app's own guard allows your
current preview hostname, so the blocking layer is the platform preview gate
outside this VM (or a stale preview tab with an old hostname; see below).

## 403 SOURCE (Phase 2 output)

```
403 SOURCE:   Dev preview proxy (scripts/dev.mjs, port 3000) — the only
              in-VM component that returns 403 with a NON-JSON body.
Component:    scripts/dev.mjs proxy request handler + upgrade handler
File:         scripts/dev.mjs:156-160 (HTTP) and :184-187 (WebSocket upgrade)
Condition:    isAllowedHost(req.headers.host) === false
              -> res.writeHead(403, text/plain)
              -> "Blocked request. This host (...) is not allowed."
Display:      src/lib/api.ts:190  `Request failed (${response.status})`
              (fallback used when error.message is absent — plain-text body)
```

The same message can also be produced outside the VM by the preview gate
itself. I proved the gate exists: the cloud browser tab for this chat shows
"This preview is private... gets this 403" and got **no network traffic at
all** — the request never reached port 3000.

## Evidence

### 1. The API never returned 403 (Phases 1–4)

Traced requests in `/tmp/lumo-dev.log` since tracing was added:

```
status:  200×269, 304×18, 401×4, 201×2, 503×1, 500×1     403×0, 429×0
reasons: unauthorized×4, database_unavailable×1, internal_error×1
```

- Every traced line carries `requestId, timestamp, userId, sessionId,
  workspaceId, agentId, route, statusCode, errorReason, tokenAgeSeconds`.
- Authenticated token ages logged: 7,492s to 8,303s (about 2.1–2.3 hours),
  all status 200/304. **No failure at any token age.**
- Sessions live 30 days (`SESSION_TTL_DAYS`, cookie `Max-Age=2592000`).
  A 30-day session cannot expire at 30–90 seconds. Phase 3 verdict:
  **token expiry is not the cause.** There is no JWT and no Clerk in this
  stack; Clerk's 60-second auto-refresh model does not apply here.

### 2. The exact text proves the source (Phase 2)

`Request failed (403)` is produced at exactly one place in the client:

```ts
// src/lib/api.ts:190
const fallback = ... : `Request failed (${response.status})`;
throw new ApiError(response.status, error?.message ?? fallback, ...)
```

It appears **only if the response body has no `error.message`**. Every API
403 (CSRF, RBAC, workspace, plan limit…) carries `error.message`, so none of
them can print this text. A plain-text 403 body can. Reproduced live:

```
curl -H "Host: bogus.example.com" http://127.0.0.1:3000/api/agents (POST)
→ HTTP/1.1 403 Forbidden, Content-Type: text/plain
→ Blocked request. This host ("bogus.example.com") is not allowed.
→ client prints: Request Failed (403)        ← your symptom, reproduced
```

### 3. Host tests — your current hostname passes (Phase 2/6)

```
pv-015a5b790c2d-a37l-a879a4a3-...freebuff.site  → 200 (via :3000, full chain)
pv-015a5b790c2d-a37l-2f7d7ac9-...freebuff.site  → 200
hxbvaskrm9-3000.agent37.app                     → 200
bogus.example.com                               → 403 plain text (see above)
```

All five preview hostnames found in this chat's browser tabs pass
`isAllowedHost`. The pattern is
`^pv-015a5b790c2d-[a-z0-9-]+[.](style.dev|freebuff.site)$ | ^[a-z0-9]+-[0-9]+[.]agent37[.]app$`
(`scripts/dev.mjs:54-58`). Hosts it denies: bare `3000.agent37.app`,
uppercase names, `pv-<slug>.style.dev` with no suffix part, and any other
domain. **If your browser tab uses any such host, every request fails at
the proxy and the API log stays clean — exactly what we see.**

### 4. The platform gate blocks before the VM (proved in browser)

The cloud browser tab `pv-...-a879a4a3.../app/delivery` renders only:
"This preview is private. Open it from the Browser panel in Freebuff,
signed in as the project owner... gets this 403 even when the dev server
is healthy." Its network log is **empty**. The request died at the gate,
before port 3000. This gate is outside the VM; app code cannot change it.
Older deferred tabs in the same browser use older hostnames
(`-1f4654fa-...`, `-65410544-...`, `-d69fdc35-...`) — a stale tab from a
previous session/restart is a prime suspect for "works, then fails": the
gate may accept it briefly (cached sign-in) and then re-check and block.

### 5. Timers: no 30–90s expiry exists in app code (Phase 3)

Searched all `setTimeout`/`setInterval`/TTL constants. Candidates near your
window: rate-limit window 60s (returns **429**, never 403; log shows 0×429),
TOTP 30s step (login only), refetch intervals 30s/60s (read-only GETs).
None returns 403. The 30–90s timing therefore matches the **preview
gate / proxy path**, not a token or app timer.

### 6. Environment (Phase 5)

```
DATABASE_URL      present (.env.local)     SESSION_SECRET  from data/.dev-secrets.json (dev)
CLERK_SECRET_KEY  absent — not used by this stack
JWT_SECRET        absent — not used (no JWTs issued)
COMPOSIO_API_KEY  absent from env; read from encrypted DB settings
                  (server/lib/composio-settings-store.ts:41); health probe = ok
OPENAI_API_KEY    absent from env; provider keys are encrypted in DB;
                  health reports aiProviders=configured
REDIS_URL         absent — not used (jobs poll the DB every 1.5s)
```

Missing env vars cannot cause a 403; the app boots and serves 200s.

### 7. Rate limiting (Phase 6)

`server/lib/rate-limit.ts` returns 429 `rate_limited` only. Log: **0×429**.
Not the cause. (Limits: 240/min general, 20/min auth per IP+email.)

### 8. Composio (Phase 7)

`server/lib/composio.ts:101-104` logs upstream status + slug and converts
the error to a 502 with a hint message — the browser would show that
message, never "Request Failed (403)". Live probe in `/api/health/detail`:
`composio: ok`. No Composio 401/403 in the log. Not the cause.

### 9. Tenant resolution (Phase 4)

Traced requests show `workspaceId` resolved for the signed-in user
(`d1820ea9-...`); zero `unknown_org` events in the log. The `unknown_org`
403 carries a real message, so it cannot print the generic text either.

## ROOT CAUSE

**Component:** Preview path — platform preview gate (outside VM), with the
in-VM dev proxy (`scripts/dev.mjs`) as the same failure shape.
**Condition:** The browser's preview hostname is not accepted at request
time (stale tab/hostname, or gate sign-in check), so the request is blocked
with a plain-text 403. The API never sees it (0 API 403s in log).
**Why "after 30–90 seconds":** the first load can pass on cached gate
sign-in / already-loaded page; later API calls hit a fresh gate check and
fail. No app token or timer expires at 30–90s (proved above).
**Why previous fixes did not solve it:** they fixed API-side 403s (CSRF
cookie derivation, descriptive reasons). Those 403s carry real messages.
Your visible text can only come from a non-API plain-text 403.

## REPRODUCTION STEPS

1. Any request to port 3000 with a denied Host → plain-text 403 (proved).
2. Client fallback at `src/lib/api.ts:190` prints `Request failed (403)`
   for any 403 without `error.message` (code proof).
3. Cloud browser tab → gate page, empty network log, API log unchanged.

## CORRECT FIX (Phase 9 — minimal, after proof)

1. **Use a fresh preview tab** from the Browser panel (current hostname).
   Close stale tabs from earlier sessions. This is the user-side fix for
   the gate.
2. **In-VM hardening (one small change, only if you approve):** make the
   dev proxy return the same JSON shape `{error:{code,message}}` for its
   host-block 403, and log `host + path + time` for every block. Then any
   future block shows *why* ("This host ... is not allowed") instead of
   "Request Failed (403)", and the log proves it instantly.
3. **Client hardening (small):** in `api.ts`, when the body is plain text,
   show the first line of the body. A blocked-host message becomes visible
   verbatim. No auth behaviour changes.
4. **Do not** widen the proxy pattern to `*` and do not disable Vite's host
   check — the allowlist is a sandbox guard. Do not add Clerk/JWT/Redis;
   the stack does not use them and they cannot affect this failure.

## RISK LEVEL

- Stale/gate-blocked preview tab: **High likelihood, Low impact** — reload
  from a fresh panel tab fixes it; no data risk.
- Dev proxy blocks a legitimate new hostname shape: **Medium** — fix by
  adding that exact host via `PREVIEW_ORIGIN` env or the panel, not `*`.
- App auth/CSRF/token causes: **Ruled out by evidence** (0 API 403s).

## TEST PLAN

1. Open a fresh preview tab from the Browser panel. Confirm the app loads.
2. Run 2 minutes of normal use. Confirm `/tmp/lumo-dev.log` shows only
   200s (or descriptive API errors with reasons) — no plain-text 403s.
3. Negative test: `curl -H "Host: bogus.example.com" :3000/api/health/live`
   → observe the new JSON reason after fix (2), and the log line.
4. If it recurs: note the exact hostname in the tab address bar and the
   time; send both. That pair identifies gate vs proxy in one step.

## What I need from you to close this

Tell me the **exact hostname** in the failing tab's address bar
(`pv-....freebuff.site` or `....agent37.app`) and whether a **fresh panel
tab** fixes it. With that one fact I can confirm gate vs in-VM proxy
for certain. I changed no app code in this pass, per your instruction.
