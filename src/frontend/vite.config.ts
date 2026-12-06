import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The frontend builds into ../dist/frontend (relative to this file) so the
// Fastify static plugin (FRONTEND_DIST_DIR) can serve it from the project root.
//
// manualChunks splits the heavy vendor libs (antd, recharts, react) into their
// own chunks so the initial entry stays well under the 1500 kB warning limit.
// Route pages are lazy-loaded in router.tsx, so recharts/d3 only download when
// the user actually opens a dashboard/reports page.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../../dist/frontend',
    emptyOutDir: true,
    sourcemap: false,
    // antd v5 + its rc-* / @ant-design/* (icons, cssinjs, colors) deps are
    // mutually entangled (antd ↔ rc-*, antd ↔ icons), so any sub-split produces
    // circular chunk warnings. Bundle them as ONE acyclic vendor blob (~1 MB,
    // ~315 kB gzip, loaded once and cached) and set a modest limit above it.
    chunkSizeWarningLimit: 1100,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          // antd + rc-* internals + all @ant-design/* — kept together because
          // splitting them creates circular chunk dependencies.
          if (
            id.includes('/antd/') ||
            id.includes('@ant-design/') ||
            id.includes('/rc-')
          ) {
            return 'antd-vendor';
          }
          // recharts depends on d3-* modules; bundle together as the "charts" chunk.
          if (id.includes('/recharts/') || id.includes('/d3-') || id.includes('/victory/')) return 'charts';
          // react core + router: preloaded on every page, keep them in one stable chunk.
          if (id.includes('/react-dom/') || id.includes('/react-router') || id.includes('/react/')) return 'react-vendor';
          // small utilities shared across pages.
          if (id.includes('/axios/') || id.includes('/dayjs/') || id.includes('/zustand/')) return 'vendor';
          return undefined;
        },
      },
    },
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
