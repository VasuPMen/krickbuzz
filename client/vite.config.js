import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Only VITE_-prefixed variables are exposed to browser code. Keep secrets out of VITE_ names.
export default defineConfig({
  plugins: [react()],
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
