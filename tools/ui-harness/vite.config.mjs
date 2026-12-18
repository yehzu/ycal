// Dev-only browser harness for the renderer (T-738 verification).
// Runs the real renderer in a plain browser with window.ycal stubbed from
// JSON, so UI work can be checked without launching Electron (whose dev
// mode shares userData / cli.sock with the installed app).
//
//   YCAL_HARNESS_PROTOTYPE=/path/yCal-B.html npx vite --config tools/ui-harness/vite.config.mjs
//   YCAL_HARNESS_DATA=/path/export-dir       npx vite --config tools/ui-harness/vite.config.mjs
//
// Not part of `npm run build`; nothing here ships.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { loadHarnessData } from './data.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const pkg = JSON.parse(readFileSync(resolve(repo, 'package.json'), 'utf8'));

export default defineConfig({
  root: here,
  resolve: {
    alias: {
      '@shared': resolve(repo, 'src/shared'),
      '@renderer': resolve(repo, 'src/renderer/src'),
    },
  },
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: { port: Number(process.env.HARNESS_PORT || 5199), strictPort: true, fs: { allow: [repo] } },
  plugins: [
    react(),
    {
      name: 'ycal-harness-data',
      configureServer(server) {
        server.middlewares.use('/__harness/data.json', (_req, res) => {
          try {
            const data = loadHarnessData();
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(data));
          } catch (e) {
            res.statusCode = 500;
            res.end(String(e && e.message ? e.message : e));
          }
        });
      },
    },
  ],
});
