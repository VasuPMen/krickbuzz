import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Only VITE_-prefixed variables are exposed to browser code. Keep secrets out of VITE_ names.
// BACKEND_URL is the API's public address. PROXY_SECRET is only checked here and never reaches the browser files.
const backend = process.env.BACKEND_URL ?? '';
if (process.env.VERCEL && !(/^https:\/\/[^/]+$/.test(backend) && process.env.PROXY_SECRET)) {
  throw new Error('Set BACKEND_URL (https address of the API, without a trailing slash) and PROXY_SECRET in the Vercel project.');
}

export default defineConfig({
  plugins: [react()],
  define: { 'import.meta.env.VITE_LIVE_URL': JSON.stringify(backend) },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // Development: browser calls /api, Vite forwards to the Express server.
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: false,
        // Live updates use a WebSocket on /api/live.
        ws: true,
      },
    },
  },
  build: {
    sourcemap: false,
  },
});
