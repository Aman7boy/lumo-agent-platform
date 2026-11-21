import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const API_TARGET = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:4000';

/**
 * Preview environments are served from a per-chat tunnel hostname. Allow that
 * exact hostname when the preview origin is provided, so the embedded preview
 * is not rejected by Vite's host check (403 "This host is not allowed").
 */
function previewAllowedHosts(): string[] | undefined {
  const hosts = new Set<string>();
  const sources = [
    process.env.PREVIEW_ORIGIN,
    process.env.PREVIEW_HOST,
    process.env.PREVIEW_HOSTNAME,
    process.env.FREEBUFF_PREVIEW_ORIGIN,
    process.env.APP_ORIGIN,
  ];
  for (const raw of sources) {
    if (!raw) continue;
    try {
      const hostname = new URL(raw.includes('://') ? raw : `https://${raw}`).hostname;
      if (hostname) hosts.add(hostname);
    } catch {
      // Ignore malformed values; Vite falls back to its own defaults.
    }
  }
  return hosts.size > 0 ? [...hosts] : undefined;
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '0.0.0.0',
    port: Number(process.env.CLIENT_PORT ?? 3000),
    strictPort: true,
    // Per-session preview hostnames also come in through
    // __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS, which Vite appends automatically.
    // No VM-specific hostname is hardcoded here.
    allowedHosts: previewAllowedHosts(),
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/widget.js': { target: API_TARGET, changeOrigin: true },
      '/health': { target: API_TARGET, changeOrigin: true },
    },
  },
  // Pre-bundle the heavier client deps at startup. Otherwise Vite discovers
  // them mid-navigation, returns 503 while re-optimizing and forces a full
  // reload (a blank frame) on the first load of pages such as /login.
  optimizeDeps: {
    include: ['recharts', 'react-markdown', 'remark-gfm'],
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
  },
});