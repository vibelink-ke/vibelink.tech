import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

// The version in the sidebar: 1.4.6 from the 1 Jan 2027 release, then one higher for every update, each part
// rolling over at 10 like an odometer — 1.4.9 is followed by 1.5.0, 1.9.9 by 2.0.0. Every user-visible change adds
// one item to public/changelog.json, so the count of items is the count of updates. VERSION_BASE is how many items
// there were at 1.4.6.
const VERSION_START = 146; // 1.4.6
const VERSION_BASE = 396;
let updates = VERSION_BASE;
try {
  updates = JSON.parse(readFileSync(new URL('./public/changelog.json', import.meta.url)))
    .reduce((n, e) => n + (e.items?.length ?? 0), 0);
} catch { /* no changelog: stays at the start */ }
const v = VERSION_START + Math.max(0, updates - VERSION_BASE);
const APP_VERSION = `${Math.floor(v / 100)}.${Math.floor(v / 10) % 10}.${v % 10}`;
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
