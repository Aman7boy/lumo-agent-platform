import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const API_TARGET = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:4000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '0.0.0.0',
    port: Number(process.env.CLIENT_PORT ?? 3000),
    strictPort: true,
    // Preview hostnames are supplied per-session via
    // __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS (Vite appends them automatically),
    // so no VM-specific hostname is hardcoded here.
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: false },
      '/widget.js': { target: API_TARGET, changeOrigin: false },
      '/health': { target: API_TARGET, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
  },
});