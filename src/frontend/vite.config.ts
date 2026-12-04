import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The frontend builds into ../dist/frontend (relative to this file) so the
// Fastify static plugin (FRONTEND_DIST_DIR) can serve it from the project root.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../../dist/frontend',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  server: {
    port: 5173,
    // Proxy API calls to the backend during local dev.
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});
