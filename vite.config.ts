import { cpSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    {
      name: 'copy-reports-to-dist',
      closeBundle() {
        const reportsDir = resolve(rootDir, 'reports');
        if (existsSync(reportsDir)) {
          cpSync(reportsDir, resolve(rootDir, 'dist/reports'), { recursive: true });
        }
      },
    },
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(rootDir, 'index.html'),
        visits: resolve(rootDir, 'visits.html'),
        skewbot: resolve(rootDir, 'skewbot.html'),
        hiro: resolve(rootDir, 'hiro.html'),
        health: resolve(rootDir, 'health.html'),
      },
    },
  },
});
