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
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          // @ant-design/icons is a large SVG icon set — split it out so it
          // loads in parallel with antd and the antd-vendor chunk stays under
          // the size limit.
          if (id.includes('@ant-design/icons')) return 'antd-icons';
          // antd's rc-* widget internals (rc-table, rc-picker, rc-field-form,
          // rc-tree, …) — a big shared substrate; keep them in their own
          // parallel-fetched chunk rather than bloating antd-vendor.
          if (id.includes('/rc-')) return 'rc-vendor';
          // antd itself + the remaining @ant-design/* helpers (cssinjs, colors).
          if (id.includes('/antd/') || id.includes('@ant-design/')) return 'antd-vendor';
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
