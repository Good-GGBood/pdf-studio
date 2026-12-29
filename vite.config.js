import { defineConfig } from 'vite';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const pdfjsRoot = resolve(root, 'node_modules/pdfjs-dist');
const pdfjsVersion = JSON.parse(readFileSync(resolve(pdfjsRoot, 'package.json'), 'utf8')).version;

export default defineConfig({
  base: process.env.VITE_BASE || '/tools/pdf-studio/',
  define: { __PDFJS_ASSET_VERSION__: JSON.stringify(pdfjsVersion) },
  plugins: [{ name: 'local-pdf-assets',
    configureServer(server) {
      // Match only files from PDF.js' four resource directories. Vite's HTML
      // fallback otherwise returns index.html instead of CMaps and WASM in dev.
      const prefix = server.config.base + 'pdfjs/' + pdfjsVersion + '/';
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0] || '';
        if (!path.startsWith(prefix)) return next();
        const asset = path.slice(prefix.length);
        if (!/^(cmaps|standard_fonts|wasm|iccs)\/[\w.-]+\.[\w]+$/.test(asset)) return next();
        const file = resolve(pdfjsRoot, asset);
        if (!existsSync(file)) { res.statusCode = 404; res.end(); return; }
        res.setHeader('Content-Type', file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
        res.end(readFileSync(file));
      });
    },
    closeBundle() {
    for (const name of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
      const source = resolve(pdfjsRoot, name);
      if (existsSync(source)) cpSync(source, resolve(root, 'dist/pdfjs', pdfjsVersion, name), { recursive: true });
    }
    // Only the in-app demonstration goes into the published site.
    const samples = resolve(root, 'dist/samples');
    rmSync(samples, { recursive: true, force: true }); mkdirSync(samples, { recursive: true });
    const demo = resolve(root, 'public/samples/demo.pdf');
    if (existsSync(demo)) cpSync(demo, resolve(samples, 'demo.pdf'));
  } }],
  server: {
    host: '127.0.0.1',
    port: 5178,
    strictPort: true,
    open: false,
    watch: { ignored: ['**/*.tmpdir/**', '**/*.tmp', '**/dist/**'] }
  },
  build: { outDir: 'dist', target: 'es2022', chunkSizeWarningLimit: 8000 },
  optimizeDeps: { entries: ['index.html'], exclude: ['pdfjs-dist'] }
});
