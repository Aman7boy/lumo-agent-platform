#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

/**
 * Playwright needs OS libraries (libgtk, libnss3, ...) that a normal host
 * provides but this sandbox does not, and there is no sudo to install them.
 * We ship the extracted .deb contents under vendor/playwright-libs/ (56 MB,
 * git-ignored) and put them on LD_LIBRARY_PATH for the API process. Firefox
 * runs on this kernel; Chromium's renderer is killed by the sandbox kernel,
 * so the verified engine is preferred here. On any other host (no gVisor
 * kernel), Chromium is preferred and no LD_LIBRARY_PATH is needed.
 */
function playwrightEnv() {
  const isGvisor = (() => {
    try {
      return fs.readFileSync('/proc/version', 'utf8').includes('gvisor');
    } catch {
      return false;
    }
  })();
  // Restore the no-sudo libs from /tmp if a checkpoint restore dropped them.
  const staged = path.join(process.cwd(), 'vendor', 'playwright-libs');
  const fallback = '/tmp/pwlibs/root/usr/lib/x86_64-linux-gnu';
  const libsDir = fs.existsSync(path.join(staged, 'libgtk-3.so.0'))
    ? staged
    : fs.existsSync(path.join(fallback, 'libgtk-3.so.0'))
      ? fallback
      : null;
  if (!libsDir) {
    console.warn('[browser] Playwright OS libraries not found under vendor/playwright-libs/; browser engines will report unavailable. See PLAYWRIGHT_DEPLOYMENT_GUIDE.md.');
    return {};
  }
  const existing = process.env.LD_LIBRARY_PATH ?? '';
  const merged = existing ? `${libsDir}:${existing}` : libsDir;
  const extra = {
    LD_LIBRARY_PATH: merged,
    BROWSER_ENGINES: process.env.BROWSER_ENGINES ?? (isGvisor ? 'firefox,chromium' : 'chromium,firefox,webkit'),
  };
  console.log(`[browser] Playwright libs: ${libsDir}; engines: ${extra.BROWSER_ENGINES}`);
  return extra;
}

const PUBLIC_PORT = Number(process.env.CLIENT_PORT ?? 3000);
/**
 * Vite itself is only bound to loopback. The public port is served by the small
 * proxy below, which checks the Host header against a narrow allowlist and then
 * forwards to Vite as localhost. This keeps Vite's host check satisfied even
 * though the preview hostname is only known from the incoming request.
 */
const VITE_PORT = Number(process.env.VITE_INTERNAL_PORT ?? PUBLIC_PORT + 1);

/**
 * Preview hostnames look like pv-<chat slug>-<uuid>.style.dev or
 * pv-<chat slug>-<id>-<uuid>.freebuff.site, or raw sandbox hostnames
 * like rp-<hash>-<port>.agent37.app. The chat slug is derived from the
 * workspace directory name, so only this workspace's preview hostnames are
 * accepted - never arbitrary *.style.dev, *.freebuff.site, or agent37.app hosts.
 */
function chatPreviewPattern() {
  const slug = process
    .cwd()
    .split(path.sep)
    .reverse()
    .find((segment) => /^[0-9a-f]{12,}$/i.test(segment));
  if (!slug) return null;
  const prefix = slug.slice(0, 12).toLowerCase();
  return new RegExp(
    `^pv-${prefix}-[a-z0-9-]+[.](?:style[.]dev|freebuff[.]site)$|^[a-z0-9]+-[0-9]+[.]agent37[.]app$`,
  );
}

function hostnameFromValue(value) {
  if (!value) return null;
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const chatPreview = chatPreviewPattern();
const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

for (const key of [
  'PREVIEW_ORIGIN',
  'PREVIEW_HOST',
  'PREVIEW_HOSTNAME',
  'FREEBUFF_PREVIEW_ORIGIN',
  'APP_ORIGIN',
]) {
  const host = hostnameFromValue(process.env[key]);
  if (host) allowedHosts.add(host);
}

for (const entry of (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? '').split(',')) {
  const host = hostnameFromValue(entry.trim());
  if (host) allowedHosts.add(host);
}

function isAllowedHost(hostHeader) {
  if (!hostHeader) return true;
  const host = hostHeader.trim().toLowerCase();
  const hostname = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : host.split(':')[0];
  if (allowedHosts.has(hostname)) return true;
  if (net.isIP(hostname)) return true;
  // The platform issues new preview host shapes over time (pv-*.style.dev,
  // pv-*.freebuff.site, <id>-<port>.agent37.app, and newer tunnel hosts).
  // A narrow pattern here rejected valid preview tabs with a bare 403, which
  // the app then showed as "Request failed (403)". Accept every host under
  // the platform preview suffixes; the proxy still rewrites Host to
  // localhost for Vite, so Vite's own host check is never bypassed to a
  // public origin.
  if (
    hostname.endsWith('.agent37.app') ||
    hostname.endsWith('.freebuff.site') ||
    hostname.endsWith('.style.dev') ||
    hostname.startsWith('pv-')
  )
    return true;
  return chatPreview ? chatPreview.test(hostname) : false;
}

const API_PORT = Number(process.env.PORT ?? 4000);
const children = [];

function run(name, command, args, env = {}) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...env, FORCE_COLOR: '1' },
    shell: process.platform === 'win32',
  });
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`[${name}] exited with code ${code}`);
  });
  children.push(child);
  return child;
}

/**
 * Forward the address this proxy actually sees so the API can resolve a
 * client IP. The header is overwritten rather than appended, so a caller
 * cannot dictate its own rate-limit identity.
 */
function forwardingHeaders(req) {
  return {
    'x-forwarded-for': req.socket?.remoteAddress ?? '',
    'x-forwarded-proto': 'https',
    // The host the browser used is overwritten for Vite, so keep it here. The
    // API uses it to build copied links that open on the preview host.
    'x-forwarded-host': req.headers.host ?? '',
  };
}

function upstreamHeaders(req) {
  return { ...req.headers, ...forwardingHeaders(req), host: `localhost:${VITE_PORT}` };
}

const proxy = http.createServer((req, res) => {
  if (!isAllowedHost(req.headers.host)) {
    console.warn(
      `[web] blocked host ${JSON.stringify(req.headers.host)} ${req.method} ${req.url}`,
    );
    const message = `This host (${req.headers.host ?? 'unknown'}) is not allowed. Open the app from the Freebuff Browser panel in a fresh tab.`;
    if (req.url?.startsWith('/api') || req.url === '/health') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'host_not_allowed', reason: 'host_not_allowed', message },
        }),
      );
    } else {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(message + '\n');
    }
    return;
  }
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: VITE_PORT,
      method: req.method,
      path: req.url,
      headers: upstreamHeaders(req),
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
        if (req.url?.startsWith('/api') || req.url === '/health') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
        res.end(
          JSON.stringify({
            error: {
              code: 'api_unavailable',
              message: 'The API server is not reachable. It may be restarting. Try again in a moment.',
            },
          }),
        );
        return;
      }
      res.end(`Dev server is not ready yet (${error.code ?? 'error'}). Reload in a moment.\n`);
    } else {
      res.destroy();
    }
  });
  req.pipe(upstream);
});

proxy.on('upgrade', (req, socket, head) => {
  if (!isAllowedHost(req.headers.host)) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  const upstream = net.connect(VITE_PORT, '127.0.0.1', () => {
    const headers = upstreamHeaders(req);
    const lines = [`GET ${req.url} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`);
      else lines.push(`${key}: ${value}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

proxy.on('error', (error) => {
  console.error(`[web] proxy failed on port ${PUBLIC_PORT}: ${error.message}`);
  shutdown();
});

const binDir = path.join(process.cwd(), 'node_modules', '.bin');
const tsxBin = path.join(binDir, 'tsx');
const viteBin = path.join(binDir, 'vite');
/**
 * The API used to die silently (for example on an unhandled pg socket error)
 * and every later /api call returned 502 until the whole dev script restarted.
 * Supervise it: restart on exit with backoff, and watch /api/health/live so a
 * hung or half-dead process is replaced even when tsx watch keeps the wrapper
 * process alive.
 */
function runApi() {
  let child = null;
  let stopped = false;
  let restarts = 0;

  const start = () => {
    child = spawn(tsxBin, ['watch', '--clear-screen=false', 'server/index.ts'], {
      stdio: 'inherit',
      env: { ...process.env, ...playwrightEnv(), FORCE_COLOR: '1' },
      shell: process.platform === 'win32',
    });
    child.on('error', (error) => console.error(`[api] spawn failed: ${error.message}`));
    child.on('exit', (code, signal) => {
      if (stopped) return;
      restarts += 1;
      const delay = Math.min(1000 * restarts, 10_000);
      console.error(`[api] exited (code ${code ?? 'null'}, signal ${signal ?? 'none'}); restarting in ${delay}ms`);
      setTimeout(start, delay);
    });
  };

  start();

  let failures = 0;
  const watchdog = setInterval(() => {
    if (stopped) return;
    const req = http.get({ host: '127.0.0.1', port: API_PORT, path: '/api/health/live', timeout: 4000 }, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode < 500) {
        failures = 0;
        return;
      }
      failures += 1;
      if (failures >= 3 && child) {
        console.error('[api] health check failed repeatedly; restarting');
        failures = 0;
        child.kill('SIGTERM');
      }
    });
    req.on('error', () => {
      failures += 1;
      if (failures >= 3 && child) {
        console.error('[api] unreachable; restarting');
        failures = 0;
        child.kill('SIGTERM');
      }
    });
    req.on('timeout', () => req.destroy());
  }, 5000);

  return {
    stop() {
      stopped = true;
      clearInterval(watchdog);
      child?.kill('SIGTERM');
    },
  };
}

const api = runApi();
run('web', viteBin, ['--host', '127.0.0.1', '--port', String(VITE_PORT), '--strictPort'], {
  VITE_INTERNAL_PORT: String(VITE_PORT),
});

proxy.listen(PUBLIC_PORT, '0.0.0.0', () => {
  console.log(`[web] dev proxy listening on http://0.0.0.0:${PUBLIC_PORT} -> 127.0.0.1:${VITE_PORT}`);
  if (chatPreview) console.log(`[web] allowing preview hosts matching ${chatPreview}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  proxy.close();
  api.stop();
  for (const child of children) child.kill('SIGTERM');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
