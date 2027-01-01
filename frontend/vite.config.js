import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

// The version in the sidebar. It was typed in by hand ("v2.4") and so never moved. Now it is 2.<number of
// changelog entries>: every user-visible change adds one (see public/changelog.json), so each release that
// changes anything shows a higher number, with the build time beside it.
let releases = 0;
try { releases = JSON.parse(readFileSync(new URL('./public/changelog.json', import.meta.url))).length; } catch { /* no changelog: 2.0 */ }
const APP_VERSION = `2.${releases}`;
const BUILT_AT = new Date().toISOString();

// The Express backend resolves the tenant from the request hostname
// (tenantByHost -> subdomain), so proxied calls carry an explicit Host header.
const API = process.env.VITE_API_ORIGIN ?? 'http://localhost:8080';
const TENANT_HOST = process.env.VITE_TENANT_HOST ?? 'demo.vibelink.tech';

const proxy = Object.fromEntries(
  ['/api', '/portal', '/radius', '/webhooks'].map((p) => [
    p,
    {
      target: API,
      changeOrigin: true,
      headers: { Host: TENANT_HOST },
    },
  ])
);

export default defineConfig({
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(APP_VERSION),
    'import.meta.env.VITE_BUILT_AT': JSON.stringify(BUILT_AT),
  },
  build: {
    rollupOptions: {
      output: {
        /**
         * React and the router in their own chunk.
         *
         * They change only when a dependency is upgraded, so a browser that has
         * them keeps them across every deploy — while the app chunk, which
         * changes constantly, is the only thing re-downloaded.
         */
        manualChunks(id) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) return 'react';
          if (id.includes('node_modules/leaflet')) return 'leaflet';
        },
      },
    },
  },
  plugins: [react()],
  server: { port: 5173, proxy },
});
