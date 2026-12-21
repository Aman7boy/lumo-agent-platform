# Playwright Deployment Guide — Lumo Browser Automation

## What must be installed on the host

Playwright is code-only until binaries + system libraries exist. The app boots without them and honestly reports `status: "unavailable"` per engine via `GET /api/browser/health` — it never fakes availability.

### Normal Linux host (recommended)

```bash
npm install                      # includes playwright ^1.66.0
npx playwright install --with-deps chromium    # browser + OS deps (needs sudo/apt)
# optional extra engines:
npx playwright install --with-deps firefox webkit
```

`--with-deps` installs the required system libraries (X11, GTK, NSS, etc.). On Debian/Ubuntu the Chromium set includes `libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64 libglib2.0-0t64 libgtk-3-0t64` etc. (Playwright's own installer manages this).

### This sandbox (no root) — proven recipe used for verification

No sudo is available (`id -u` is a non-root uid), so libraries were fetched as debs into a custom apt state and extracted — useful for restricted CI/sandboxes:

```bash
mkdir -p /tmp/pwapt/lists /tmp/pwapt/cache /tmp/pwlibs/debs
apt-get -o Dir::State=/tmp/pwapt -o Dir::State::lists=/tmp/pwapt/lists \
        -o Dir::Cache=/tmp/pwapt/cache update
cd /tmp/pwlibs/debs
apt-get -o Dir::State=/tmp/pwapt -o Dir::State::lists=/tmp/pwapt/lists \
        -o Dir::Cache=/tmp/pwapt/cache download \
        libx11-xcb1 libxcursor1 libgtk-3-0t64 libpangocairo-1.0-0 \
        libgdk-pixbuf-2.0-0 libpangoft2-1.0-0 libepoxy0 libwayland-client0 \
        libwayland-cursor0 libwayland-egl1 libxinerama1 libwayland-server0 \
        libffi8 libxml2 libxkbcommon0 libjpeg-turbo8 libfribidi0 libharfbuzz0b \
        libthai0 libxcb-render0 libxcb-shm0 libdatadir1 libgraphite2-3 \
        libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 \
        libdrm2 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
        libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64 \
        libglib2.0-0t64 libdbus-1-3 libexpat1
for d in *.deb; do dpkg-deb -x "$d" /tmp/pwlibs/root; done
npx playwright install firefox   # and/or chromium
LD_LIBRARY_PATH=/tmp/pwlibs/root/usr/lib/x86_64-linux-gnu npm run dev
```

Notes:
- Ubuntu noble renamed packages need the `t64` suffix (`libatspi2.0-0t64`, `libatk1.0-0t64`, `libglib2.0-0t64`, `libasound2t64`, `libgtk-3-0t64`, `libcups2t64`).
- `libgraphite2-3` (not `libgraphite2`).
- Processes and `/tmp` contents do not survive a checkpoint restore — redo this after restore if libs are missing. Check with `ldd ~/.cache/ms-playwright/firefox-*/firefox/firefox | grep "not found"`.
- **Chromium limitation in this sandbox**: even with all libraries present, the gVisor kernel kills the Chromium renderer on page navigation (exit 134/133). Firefox works. On a normal host/kernel Chromium is fine and is the preferred default engine. Do not waste time debugging Chromium flags here; use Firefox (`BROWSER_ENGINES=firefox,chromium`).

## Environment variables

Set in the server environment (never hardcode; never commit secrets):

| Variable | Default | Meaning |
|---|---|---|
| `BROWSER_ENABLED` | `1` | Master switch; `0` disables (health reports `disabled`) |
| `BROWSER_ENGINES` | `chromium,firefox,webkit` | Probe order; first engine that actually loads a page is used |
| `BROWSER_EXECUTABLE_PATH` | — | Custom browser binary path |
| `BROWSER_HEADLESS` | `1` | Headless mode |
| `BROWSER_MAX_DURATION_MS` | (config default) | Hard deadline per run → `timed_out` |
| `BROWSER_DEFAULT_TIMEOUT_MS` | (config default) | Per-navigation/action timeout |
| `BROWSER_MAX_STEPS` | (config default) | Max browser steps per workflow |
| `BROWSER_MAX_PAGES` | (config default) | Scrape page cap |
| `BROWSER_MAX_DOWNLOAD_BYTES` | (config default) | Download size cap (oversized rejected) |
| `BROWSER_MAX_CONCURRENCY` | (config default) | Parallel browser runs (waiter queue beyond) |
| `BROWSER_SESSION_TTL_MINUTES` | (config default) | Saved-session + live-session expiry |
| `BROWSER_ALLOW_TEST_SITE` | `0` | **Tests only** — allows loopback URLs (e.g. local test site). Never set in production. |
| `BROWSER_LAUNCH_ARGS` | `--no-sandbox --disable-dev-shm-usage --disable-gpu --disable-blink-features=AutomationControlled` | Launch flags |

Existing secrets remain required as before (`DATABASE_URL` or embedded PGlite, `SESSION_SECRET`, `MASTER_KEY` for encryption — browser session storage state is encrypted with the same master key).

## Verifying the deployment

```bash
# 1. health must show a real available engine (launch probe, not a config claim)
curl -s http://localhost:3000/api/browser/health   # needs auth cookie; browser UI badge does the same

# 2. full real-browser suite (spawns its own server + local test site)
LD_LIBRARY_PATH=/tmp/pwlibs/root/usr/lib/x86_64-linux-gnu \
BROWSER_ENGINES=firefox,chromium timeout 280 npx tsx tests/browser.test.ts
# expect: Browser tests: 50 passed, 0 failed

# 3. regression
timeout 280 npx tsx tests/api.test.ts   # expect: 163 passed, 0 failed
```

## Operational notes

- Browser work runs in the existing Postgres job worker (`npm run dev` / production server start the worker automatically). Do not scale the web process and worker separately without checking `BROWSER_MAX_CONCURRENCY` against host memory (~hundreds of MB per browser).
- Artifacts persist under `DATA_DIR` (`data/uploads/browser/<orgId>/<executionId>/`); ensure persistent storage in production or downloads/screenshots are lost on redeploy.
- Migrations: `npm run migrate` applies `027_browser_automation.sql` (also auto-applied at boot in the test/dev flow).
- If `GET /api/browser/health` reports all engines unavailable, the Automations page shows that honestly; fix binaries/libs per above — there is no fallback fake execution.
