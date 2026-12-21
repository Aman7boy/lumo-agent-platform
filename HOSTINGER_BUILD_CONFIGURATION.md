# Hostinger Build Configuration — Lumo

Evidence from this repo on 2026-12-13. Target host: `agents.creovatehq.com`.

## App shape (verified)

| Item | Value | Source |
|---|---|---|
| App root | Repo root (the folder with `package.json`) | One `package.json` only; no nested `package.json` outside `node_modules`/`dist` |
| Monorepo | No. No `pnpm-workspace.yaml`, no workspaces field | Root listing |
| Frontend | `src/` — React 19.3, Vite 8, Tailwind 4 | `package.json`, `vite.config.ts` |
| Backend | `server/` — Express 4, TypeScript (NodeNext modules) | `package.json` (`express ^4.22.3`), `tsconfig.json` |
| Shared | `shared/` — imported by both sides | `tsconfig*.json` include lists |
| Lockfile | `package-lock.json` (npm). No pnpm lockfile | Root listing |
| Node range | `>=20.12.0` (`engines`). Node 22 satisfies this; 20.12+ also works | `package.json` |

## pnpm note

The repo uses npm. If hPanel forces pnpm (`pnpm install`), it will work only if pnpm generates its own resolution — versions may drift from `package-lock.json`. Prefer npm (`npm ci`). If hPanel only offers pnpm, tell me before deploy; do not silently switch managers.

## Build command (verified — I ran the equivalent here)

Differs by mode. Pick one mode in hPanel and use its commands only.

### Mode A — build on Hostinger (upload source)

Upload source WITHOUT `node_modules/`, `dist/`, `.git/`, `.env.local`, `data/`.

```
npm ci
npm run build
npm ci --omit=dev     # optional: prune dev deps after build (build tools are devDeps here)
```

`npm run build` = `vite build && tsc -p tsconfig.json && node scripts/copy-migrations.mjs`
(`package.json` → `scripts.build`).

### Mode B — prebuilt package (recommended)

On your machine: `npm run package:hostinger` → creates `artifacts/lumo-hostinger.tar.gz`
(`dist/`, `package.json`, `package-lock.json`, `.env.production.example`, `Dockerfile`, `DEPLOY-README.txt`).
On Hostinger: upload contents to app root, then:

```
npm ci --omit=dev
```

No build command on the server in this mode.

## Start command (verified)

`package.json` → `scripts.start`: `NODE_ENV=production node dist/server/index.js`

In hPanel, do not type the whole shell command if the field expects a file. Set:
- Startup file: `dist/server/index.js`
- `NODE_ENV=production` in env vars (the start script also sets it, but env UI values win for the rest).

Entry chain: `server/index.ts` → production env gate → `initDb()` → `runMigrations()` → owner bootstrap (if email set) → `startWorker()` → `createApp()` → listen on `PORT`/`HOST`.

## Output directory (verified)

| Output | Path |
|---|---|
| Built frontend (served by Express in production) | `dist/client/` (`vite.config.ts` → `build.outDir`) |
| Compiled backend | `dist/server/` (`tsconfig.json` → `outDir: dist`, rootDir `.`) |
| SQL migrations (copied by build) | `dist/server/db/migrations/` |
| OCR language data (copied by build) | `dist/server/assets/tessdata/` |

There is no separate static-host output. Hostinger must NOT point the subdomain at `dist/client/` as a static site — the Express server serves it. Point the Node.js app at the app root with startup file `dist/server/index.js` (Mode A) or the unpacked package root (Mode B).

## Routing (verified in `server/app.ts`)

- Same origin, no CORS needed for the dashboard: frontend calls `/api/*` on the same host.
- `/health`, `/api/health`, `/api/health/live`, `/api/health/ready` — health checks.
- `/api/auth`, `/api/orgs`, `/api/agents`, `/api/providers`, `/api/tools`, `/api/integrations`, `/api/knowledge`, `/api/documents`, `/api/conversations`, `/api/deployments`, `/api/delivery`, `/api/telegram`, `/api/api-keys`, `/api/webhooks`, `/api/workflows`, `/api/browser`, `/api/dashboard`, `/api/v1`, `/api/admin` — API routers.
- `/api/public/*`, `/api/v1/*` — public/widget routes with permissive CORS (by design).
- `/widget.js` — embeddable chat widget script.
- Production only: static files from `dist/client/` + SPA fallback — any path except `api|health|widget.js` returns `index.html`. So deep links like `/login`, `/agents/...` work on refresh. No extra Hostinger rewrite rule is needed for the SPA.
- Streaming: agent chat uses SSE (`text/event-stream` in `server/routes/agents.ts` and `server/routes/public.ts`). No WebSocket server exists in this repo (no `ws`/`socket.io` dependency). If Hostinger buffers SSE, long replies may arrive late or stop. Test after deploy; fix, if needed, is a proxy/host setting — not a code rewrite.

## Vite production notes

- `vite build` only runs at build time. Vite's dev proxy (`/api` → `127.0.0.1:4000`) is dev-only and must not be configured in Hostinger.
- No `VITE_*` env vars are used by `src/`. Do not set any `VITE_*` secret in hPanel.
- Client bundle is large (~1.4 MB JS). It will load slowly on first visit; this is accepted current state, not a deploy blocker.

## What hPanel must NOT do

- Do not set the app root to the main site folder or to `creovatehq.com/public_html`.
- Do not serve `dist/client/` as a separate static website.
- Do not run `npm run dev` in production.
- Do not install with `npm install` (unpinned) when `npm ci` is available.
- Do not copy local `node_modules` or `.env.local` to the server.
