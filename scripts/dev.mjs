#!/usr/bin/env node
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const PUBLIC_PORT = Number(process.env.CLIENT_PORT ?? 3000);
/**
 * Vite itself is only bound to loopback. The public port is served by the small
 * proxy below, which checks the Host header against a narrow allowlist and then
 * forwards to Vite as localhost. This keeps Vite's host check satisfied even
 * though the preview hostname is only known from the incoming request.
 */
const VITE_PORT = Number(process.env.VITE_INTERNAL_PORT ?? PUBLIC_PORT + 1);

/**
 * Preview hostnames look like pv-<chat slug>-<uuid>.style.dev. The chat slug is
 * derived from the workspace directory name, so only this workspace's preview
 * hostnames are accepted - never arbitrary *.style.dev hosts.
 */
function chatPreviewPattern() {
  const slug = process
    .cwd()
    .split(path.sep)
    .reverse()
    .find((segment) => /^[0-9a-f]{12,}$/i.test(segment));
  if (!slug) return null;
  const prefix = slug.slice(0, 12).toLowerCase();
  return new RegExp(`^pv-${prefix}-[0-9a-f-]{36}\\.style\\.dev$`);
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
  return chatPreview ? chatPreview.test(hostname) : false;
}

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
  };
}

function upstreamHeaders(req) {
  return { ...req.headers, ...forwardingHeaders(req), host: `localhost:${VITE_PORT}` };
}

const proxy = http.createServer((req, res) => {
  if (!isAllowedHost(req.headers.host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end(`Blocked request. This host (${JSON.stringify(req.headers.host)}) is not allowed.\n`);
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
run('api', tsxBin, ['watch', '--clear-screen=false', 'server/index.ts']);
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
  for (const child of children) child.kill('SIGTERM');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
