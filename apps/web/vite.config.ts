import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const output = new URL('../../dist/web/', import.meta.url);
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    react(),
    tailwind(),
    {
      name: 'localshare-worker-version',
      apply: 'build',
      writeBundle() {
        const worker = new URL('sw.js', output);
        const html = readFileSync(new URL('index.html', output));
        const original = readFileSync(worker, 'utf8');
        const version = createHash('sha256').update(html).update(original).digest('hex').slice(0, 12);
        writeFileSync(worker, original.replace('__BUILD_ID__', version));
      },
    },
  ],
  build: {
    outDir: fileURLToPath(new URL('../../dist/web', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/node_modules\/(?:react|react-dom|scheduler)(?:\/|$)/.test(id)) return 'react';
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 3000,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8443' },
      '/socket.io': { target: 'http://127.0.0.1:8443', ws: true },
    },
  },
});
