import { cloudflare } from '@cloudflare/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// One app: the Cloudflare plugin runs the Worker (API + cron handlers) inside
// workerd during `vite dev`, and `vite build` emits both the Worker bundle and
// the static frontend assets that Workers Static Assets serves.
export default defineConfig({
  plugins: [react(), cloudflare()],
  build: {
    sourcemap: false,
    chunkSizeWarningLimit: 600,
  },
});
