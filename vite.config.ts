import { defineConfig } from 'vite';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import pkg from './package.json';
export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  build: {
    rollupOptions: { output: { manualChunks: id => {
      if (id.includes('/node_modules/@supabase/')) return 'database';
      if (id.includes('/node_modules/@js-temporal/')) return 'calendar';
    } } },
  },
  plugins: [{
    name: 'offline-shell',
    closeBundle() {
      const files = readdirSync('dist/assets').map(name => '/assets/' + name);
      const urls = ['/index.html','/manifest.webmanifest','/logo.svg','/icon.svg','/icon-192.png','/icon-512.png',...files];
      const id = createHash('sha256');
      for (const url of urls) id.update(readFileSync('dist' + url));
      const worker = readFileSync('scripts/sw-template.js', 'utf8');
      writeFileSync('dist/sw.js', worker.replace('__CACHE_NAME__', JSON.stringify('svodka-' + id.digest('hex').slice(0, 16))).replace('__SHELL__', JSON.stringify(urls)));
    },
  }],
});
